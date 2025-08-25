#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { promises as fs } from "fs";
import * as path from "path";

// 型定義
interface DocumentSearchArgs {
  query: string;
  directory?: string;
  fileTypes?: string[];
  maxResults?: number;
  caseSensitive?: boolean;
  includeMetadata?: boolean;
}

interface DocumentIndexArgs {
  directory: string;
  recursive?: boolean;
}

interface DocumentReadArgs {
  filePath: string;
  extractText?: boolean;
}

interface DocumentResult {
  file: string;
  matches: DocumentMatch[];
  metadata?: DocumentMetadata;
}

interface DocumentMatch {
  line: number;
  content: string;
  context: string;
  relevanceScore: number;
}

interface DocumentMetadata {
  size: number;
  modified: Date;
  type: string;
  wordCount?: number;
  encoding?: string;
}

interface IndexedDocument {
  path: string;
  name: string;
  type: string;
  size: number;
  modified: Date;
  content?: string;
  wordCount: number;
}

class DocumentSearchServer {
  private server: Server;
  private documentIndex: Map<string, IndexedDocument> = new Map();
  
  // サポートするドキュメント形式
  private readonly SUPPORTED_EXTENSIONS = new Set([
    '.txt', '.md', '.markdown', '.json', '.xml', '.csv', '.log',
    '.js', '.ts', '.jsx', '.tsx', '.py', '.java', '.cpp', '.c',
    '.html', '.css', '.scss', '.yaml', '.yml', '.toml', '.ini',
    '.sql', '.sh', '.bat', '.ps1', '.dockerfile', '.gitignore',
    '.readme', '.license', '.changelog'
  ]);

  constructor() {
    this.server = new Server(
      {
        name: "document-search-server",
        version: "1.0.0",
      },
      {
        capabilities: {
          resources: {},
          tools: {},
        },
      }
    );

    this.setupToolHandlers();
    this.setupResourceHandlers();
  }

  private setupToolHandlers() {
    // ツール一覧の提供
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: "search_documents",
            description: "Search for text content within documents",
            inputSchema: {
              type: "object",
              properties: {
                query: {
                  type: "string",
                  description: "Search query text",
                },
                directory: {
                  type: "string",
                  description: "Directory to search in (default: current directory)",
                  default: ".",
                },
                fileTypes: {
                  type: "array",
                  items: { type: "string" },
                  description: "File extensions to include (e.g., ['.md', '.txt'])",
                },
                maxResults: {
                  type: "number",
                  description: "Maximum number of results to return",
                  default: 20,
                },
                caseSensitive: {
                  type: "boolean",
                  description: "Whether search should be case sensitive",
                  default: false,
                },
                includeMetadata: {
                  type: "boolean",
                  description: "Include file metadata in results",
                  default: true,
                },
              },
              required: ["query"],
            },
          },
          {
            name: "index_documents",
            description: "Index documents in a directory for faster searching",
            inputSchema: {
              type: "object",
              properties: {
                directory: {
                  type: "string",
                  description: "Directory to index",
                },
                recursive: {
                  type: "boolean",
                  description: "Whether to index subdirectories recursively",
                  default: true,
                },
              },
              required: ["directory"],
            },
          },
          {
            name: "read_document",
            description: "Read and extract content from a specific document",
            inputSchema: {
              type: "object",
              properties: {
                filePath: {
                  type: "string",
                  description: "Path to the document to read",
                },
                extractText: {
                  type: "boolean",
                  description: "Whether to extract and clean text content",
                  default: true,
                },
              },
              required: ["filePath"],
            },
          },
          {
            name: "get_document_stats",
            description: "Get statistics about indexed documents",
            inputSchema: {
              type: "object",
              properties: {},
            },
          },
        ],
      };
    });

    // ツール実行ハンドラー
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args = {} } = request.params;

      try {
        switch (name) {
          case "search_documents":
            return await this.handleSearchDocuments(args);
          case "index_documents":
            return await this.handleIndexDocuments(args);
          case "read_document":
            return await this.handleReadDocument(args);
          case "get_document_stats":
            return await this.handleGetDocumentStats();
          default:
            throw new Error(`Unknown tool: ${name}`);
        }
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
          isError: true,
        };
      }
    });
  }

  private setupResourceHandlers() {
    this.server.setRequestHandler(ListResourcesRequestSchema, async () => {
      return {
        resources: [
          {
            uri: "documents://indexed",
            name: "Indexed Documents",
            description: "List of currently indexed documents",
            mimeType: "application/json",
          },
          {
            uri: "documents://stats",
            name: "Document Statistics",
            description: "Statistics about the document index",
            mimeType: "application/json",
          },
        ],
      };
    });

    this.server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      const { uri } = request.params;
      
      switch (uri) {
        case "documents://indexed":
          return {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(Array.from(this.documentIndex.values()), null, 2),
              },
            ],
          };
        case "documents://stats":
          return {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(await this.getIndexStats(), null, 2),
              },
            ],
          };
        default:
          throw new Error(`Unknown resource: ${uri}`);
      }
    });
  }

  // ツールハンドラーの実装
  private async handleSearchDocuments(args: unknown) {
    const params = this.validateArgs<DocumentSearchArgs>(args, ['query']);
    
    const {
      query,
      directory = ".",
      fileTypes,
      maxResults = 20,
      caseSensitive = false,
      includeMetadata = true
    } = params;

    // インデックスが空の場合は自動的にインデックス作成
    if (this.documentIndex.size === 0) {
      await this.indexDocuments(directory, true);
    }

    const results = await this.searchInIndex(
      query,
      directory,
      fileTypes,
      maxResults,
      caseSensitive,
      includeMetadata
    );

    let resultText = "";
    if (results.length > 0) {
      resultText = `Found ${results.length} documents matching "${query}":\n\n`;
      
      for (const result of results) {
        resultText += `📄 **${result.file}**\n`;
        
        if (includeMetadata && result.metadata) {
          const meta = result.metadata;
          resultText += `   📊 Size: ${this.formatFileSize(meta.size)} | Modified: ${meta.modified.toLocaleDateString()}\n`;
          if (meta.wordCount) {
            resultText += `   📝 Words: ${meta.wordCount}\n`;
          }
        }

        resultText += `   🎯 ${result.matches.length} matches:\n`;
        
        for (const match of result.matches.slice(0, 3)) { // 最大3マッチまで表示
          resultText += `\n   Line ${match.line} (Score: ${match.relevanceScore.toFixed(2)}):\n`;
          resultText += `   ${match.context}\n`;
        }
        
        if (result.matches.length > 3) {
          resultText += `   ... and ${result.matches.length - 3} more matches\n`;
        }
        
        resultText += "\n";
      }
    } else {
      resultText = `No documents found matching "${query}" in ${directory}`;
    }

    return {
      content: [
        {
          type: "text" as const,
          text: resultText,
        },
      ],
    };
  }

  private async handleIndexDocuments(args: unknown) {
    const params = this.validateArgs<DocumentIndexArgs>(args, ['directory']);
    const { directory, recursive = true } = params;

    const startTime = Date.now();
    const indexedCount = await this.indexDocuments(directory, recursive);
    const endTime = Date.now();
    const duration = endTime - startTime;

    const resultText = `✅ Document indexing completed!\n\n` +
      `📁 Directory: ${directory}\n` +
      `📚 Documents indexed: ${indexedCount}\n` +
      `⏱️ Time taken: ${duration}ms\n` +
      `🔍 Total documents in index: ${this.documentIndex.size}\n\n` +
      `Supported file types: ${Array.from(this.SUPPORTED_EXTENSIONS).join(', ')}`;

    return {
      content: [
        {
          type: "text" as const,
          text: resultText,
        },
      ],
    };
  }

  private async handleReadDocument(args: unknown) {
    const params = this.validateArgs<DocumentReadArgs>(args, ['filePath']);
    const { filePath, extractText = true } = params;

    try {
      const fullPath = path.resolve(filePath);
      const stats = await fs.stat(fullPath);
      
      if (!stats.isFile()) {
        throw new Error(`Path is not a file: ${filePath}`);
      }

      const content = await fs.readFile(fullPath, 'utf-8');
      const metadata = await this.getFileMetadata(fullPath);

      let resultText = `📄 **${path.basename(filePath)}**\n\n`;
      resultText += `📍 Path: ${filePath}\n`;
      resultText += `📊 Size: ${this.formatFileSize(metadata.size)}\n`;
      resultText += `📅 Modified: ${metadata.modified.toLocaleDateString()}\n`;
      
      if (metadata.wordCount) {
        resultText += `📝 Words: ${metadata.wordCount}\n`;
      }
      
      resultText += `📋 Type: ${metadata.type}\n\n`;
      
      if (extractText) {
        const cleanedContent = this.extractTextContent(content, metadata.type);
        resultText += `## Content:\n\n${cleanedContent}`;
      } else {
        resultText += `## Raw Content:\n\n${content}`;
      }

      return {
        content: [
          {
            type: "text" as const,
            text: resultText,
          },
        ],
      };
    } catch (error) {
      throw new Error(`Failed to read document: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async handleGetDocumentStats() {
    const stats = await this.getIndexStats();
    
    let resultText = `📊 **Document Index Statistics**\n\n`;
    resultText += `📚 Total documents: ${stats.totalDocuments}\n`;
    resultText += `📁 Total directories: ${stats.totalDirectories}\n`;
    resultText += `💾 Total size: ${this.formatFileSize(stats.totalSize)}\n`;
    resultText += `📝 Total words: ${stats.totalWords.toLocaleString()}\n\n`;
    
    resultText += `## File Types:\n`;
    for (const [type, count] of Object.entries(stats.fileTypes)) {
      resultText += `${type}: ${count} files\n`;
    }
    
    if (stats.recentlyModified.length > 0) {
      resultText += `\n## Recently Modified:\n`;
      for (const doc of stats.recentlyModified.slice(0, 5)) {
        resultText += `📄 ${doc.name} (${doc.modified.toLocaleDateString()})\n`;
      }
    }

    return {
      content: [
        {
          type: "text" as const,
          text: resultText,
        },
      ],
    };
  }

  // コアロジックの実装
  private async indexDocuments(directory: string, recursive: boolean): Promise<number> {
    let indexedCount = 0;
    
    const indexDirectory = async (dir: string, depth = 0) => {
      if (depth > 10) return; // 深度制限
      
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        
        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          
          if (entry.isFile()) {
            const ext = path.extname(entry.name).toLowerCase();
            
            if (this.SUPPORTED_EXTENSIONS.has(ext)) {
              try {
                const document = await this.indexSingleDocument(fullPath);
                this.documentIndex.set(fullPath, document);
                indexedCount++;
              } catch (error) {
                console.error(`Failed to index ${fullPath}:`, error);
              }
            }
          } else if (entry.isDirectory() && recursive && !entry.name.startsWith('.')) {
            await indexDirectory(fullPath, depth + 1);
          }
        }
      } catch (error) {
        console.error(`Cannot access directory: ${dir}`, error);
      }
    };

    await indexDirectory(directory);
    return indexedCount;
  }

  private async indexSingleDocument(filePath: string): Promise<IndexedDocument> {
    const stats = await fs.stat(filePath);
    const content = await fs.readFile(filePath, 'utf-8');
    const cleanContent = this.extractTextContent(content, path.extname(filePath));
    const wordCount = this.countWords(cleanContent);

    return {
      path: filePath,
      name: path.basename(filePath),
      type: path.extname(filePath).toLowerCase(),
      size: stats.size,
      modified: stats.mtime,
      content: cleanContent,
      wordCount,
    };
  }

  private async searchInIndex(
    query: string,
    directory: string,
    fileTypes?: string[],
    maxResults = 20,
    caseSensitive = false,
    includeMetadata = true
  ): Promise<DocumentResult[]> {
    const results: DocumentResult[] = [];
    const searchQuery = caseSensitive ? query : query.toLowerCase();
    const queryWords = searchQuery.split(/\s+/).filter(word => word.length > 0);

    for (const [filePath, document] of this.documentIndex) {
      // ディレクトリフィルター
      if (!filePath.startsWith(path.resolve(directory))) {
        continue;
      }

      // ファイルタイプフィルター
      if (fileTypes && fileTypes.length > 0) {
        const hasMatchingType = fileTypes.some(type => 
          document.type === type || document.type === `.${type}` || type === `${document.type.slice(1)}`
        );
        if (!hasMatchingType) {
          continue;
        }
      }

      const matches = await this.searchInDocument(document, queryWords, caseSensitive);
      
      if (matches.length > 0) {
        const result: DocumentResult = {
          file: path.relative(directory, filePath),
          matches: matches.slice(0, 5), // 最大5マッチまで
        };

        if (includeMetadata) {
          result.metadata = {
            size: document.size,
            modified: document.modified,
            type: document.type,
            wordCount: document.wordCount,
          };
        }

        results.push(result);
      }

      if (results.length >= maxResults) {
        break;
      }
    }

    // 関連度でソート
    return results.sort((a, b) => {
      const avgScoreA = a.matches.reduce((sum, match) => sum + match.relevanceScore, 0) / a.matches.length;
      const avgScoreB = b.matches.reduce((sum, match) => sum + match.relevanceScore, 0) / b.matches.length;
      return avgScoreB - avgScoreA;
    });
  }

  private async searchInDocument(
    document: IndexedDocument,
    queryWords: string[],
    caseSensitive: boolean
  ): Promise<DocumentMatch[]> {
    if (!document.content) return [];

    const matches: DocumentMatch[] = [];
    const lines = document.content.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const searchLine = caseSensitive ? line : line.toLowerCase();
      
      let relevanceScore = 0;
      let hasMatch = false;

      // 各クエリワードの一致をチェック
      for (const word of queryWords) {
        if (searchLine.includes(word)) {
          hasMatch = true;
          // 完全一致は高スコア
          if (searchLine.includes(` ${word} `) || searchLine.startsWith(word) || searchLine.endsWith(word)) {
            relevanceScore += 2;
          } else {
            relevanceScore += 1;
          }
        }
      }

      if (hasMatch) {
        // コンテキストを生成（前後1行）
        const contextLines = [];
        const start = Math.max(0, i - 1);
        const end = Math.min(lines.length - 1, i + 1);
        
        for (let j = start; j <= end; j++) {
          const prefix = j === i ? "→ " : "  ";
          contextLines.push(`${prefix}${j + 1}: ${lines[j].trim()}`);
        }

        matches.push({
          line: i + 1,
          content: line.trim(),
          context: contextLines.join('\n'),
          relevanceScore,
        });
      }
    }

    return matches.sort((a, b) => b.relevanceScore - a.relevanceScore);
  }

  // ユーティリティメソッド
  private extractTextContent(content: string, fileType: string): string {
    switch (fileType.toLowerCase()) {
      case '.json':
        try {
          return JSON.stringify(JSON.parse(content), null, 2);
        } catch {
          return content;
        }
      case '.md':
      case '.markdown':
        // Markdownの基本的なクリーニング
        return content
          .replace(/^#{1,6}\s+/gm, '') // ヘッダーマークを削除
          .replace(/\*\*(.*?)\*\*/g, '$1') // 太字マークを削除
          .replace(/\*(.*?)\*/g, '$1') // イタリックマークを削除
          .replace(/`(.*?)`/g, '$1') // インラインコードマークを削除
          .replace(/```[\s\S]*?```/g, '[CODE BLOCK]'); // コードブロックを置換
      default:
        return content;
    }
  }

  private countWords(text: string): number {
    return text.split(/\s+/).filter(word => word.length > 0).length;
  }

  private formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  }

  private async getFileMetadata(filePath: string): Promise<DocumentMetadata> {
    const stats = await fs.stat(filePath);
    const content = await fs.readFile(filePath, 'utf-8');
    const cleanContent = this.extractTextContent(content, path.extname(filePath));
    
    return {
      size: stats.size,
      modified: stats.mtime,
      type: path.extname(filePath).toLowerCase(),
      wordCount: this.countWords(cleanContent),
      encoding: 'utf-8',
    };
  }

  private async getIndexStats() {
    const docs = Array.from(this.documentIndex.values());
    const totalSize = docs.reduce((sum, doc) => sum + doc.size, 0);
    const totalWords = docs.reduce((sum, doc) => sum + doc.wordCount, 0);
    
    const fileTypes: Record<string, number> = {};
    const directories = new Set<string>();
    
    docs.forEach(doc => {
      fileTypes[doc.type] = (fileTypes[doc.type] || 0) + 1;
      directories.add(path.dirname(doc.path));
    });

    const recentlyModified = docs
      .sort((a, b) => b.modified.getTime() - a.modified.getTime())
      .slice(0, 10);

    return {
      totalDocuments: docs.length,
      totalDirectories: directories.size,
      totalSize,
      totalWords,
      fileTypes,
      recentlyModified,
    };
  }

  private validateArgs<T extends Record<string, any>>(
    args: unknown,
    requiredFields: (keyof T)[]
  ): T {
    if (!args || typeof args !== 'object') {
      throw new Error('Invalid arguments: expected object');
    }

    const typedArgs = args as T;

    for (const field of requiredFields) {
      if (!(field in typedArgs) || typedArgs[field] === undefined || typedArgs[field] === null) {
        throw new Error(`Missing required parameter: ${String(field)}`);
      }
    }

    return typedArgs;
  }

  async run() {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error("Document Search MCP server running on stdio");
  }
}

// サーバー起動
const server = new DocumentSearchServer();
server.run().catch(console.error);