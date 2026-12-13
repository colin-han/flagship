// DSH 运行时包的最小类型声明（D-108 M1）：这些包不装进本仓库，运行时从 DSH 安装目录解析（见 README「安装」）。
// 只声明插件用到的部分；以 TK-504 验证过的 @deepseek-ai/dsh@0.3.0-rc.1 为准。

declare module '@deepseek-ai/dsh-tools' {
  export interface ToolExecution {
    readonly agent?: { readonly id: string }
    readonly callId?: string
    readonly signal?: AbortSignal
  }
  export interface ToolDefinitionInput {
    name: string
    description: string
    parameters: Record<string, unknown>
    output: { schema: Record<string, unknown>; render: (args: unknown, value: string) => { type: 'text'; text: string }[] }
    execute(args: Record<string, unknown>, exec: ToolExecution): Promise<string>
  }
  export type ToolDefinition = { readonly name: string }
  export function defineTool(options: ToolDefinitionInput): ToolDefinition
}

declare module '@deepseek-ai/dsh-storage-domain' {
  import type { ZodType } from 'zod'
  export interface DomainTableSpec<V> {
    valueSchema: ZodType<V>
  }
  export interface DomainSpec {
    name: string
    version: number
    tables: Record<string, DomainTableSpec<unknown>>
  }
  export function defineDomain<S extends DomainSpec>(spec: S): S
  export function domainTable<V>(schema: ZodType<V>): DomainTableSpec<V>
}

declare module '@deepseek-ai/dsh-llm' {
  export interface UserMessageInit {
    content: { type: 'text'; text: string }[]
    source: { kind: 'user' }
  }
  export type UserMessage = { readonly role: 'user' }
  export function createUserMessage(init: UserMessageInit): UserMessage
}
