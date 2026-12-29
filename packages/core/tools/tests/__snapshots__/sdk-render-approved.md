# language: typescript

## Writing code for run_code

`run_code` takes two required arguments: `code`, the body of an async TypeScript function (erasable syntax only — no `enum` or namespaces; type annotations are advisory, the code runs type-stripped), and `description`, a short summary of what the program does. The declarations below are SDK bindings for this program. A declaration does not make its name a directly callable tool; only names supplied as separate tool schemas may be called directly. When no separate `bash` schema is supplied, invoke a declared `bash` binding inside `run_code`:

`run_code({ code: "inspect(await tools.bash({ description: 'Show current directory', command: 'pwd' }))", description: "Show current directory" })`

Inside the program:

- Call tools as `await tools.name(args)` — quoted access for exotic names: `tools["my-tool"](args)`. Every call resolves to its declared value, which may be an Image. Tool arguments must be lossless JSON.
- A FAILED tool call rejects with `ToolCallError`, whose `toolName` identifies the failed tool and whose `message` is human-readable — `try/catch` it to handle and continue.
- Independent read-only calls MAY overlap under `Promise.all` (safe calls run concurrently; mutating calls run alone, in submission order). Sequence dependent work with `await`.
- Show selected values and images with `inspect(...values)`; every other intermediate result stays out of the conversation, so extract just what you need.
- Inspecting a tool result directly shows the text that tool call returns; for example, `inspect(await tools.read({ file_path: 'README.md' }))` prints its line-numbered content.

Program-only SDK bindings:

```ts
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

declare class Image { private constructor(); readonly attachmentId: string; readonly path: string; readonly width: number; readonly height: number; }

declare function inspect(...values: unknown[]): void;

declare class ToolCallError extends Error {
  readonly name: "ToolCallError";
  readonly toolName: string;
}
```

Available `run_code` tool `bash`:

Run a command in the shell and return its output.
```ts
tools.bash: (args: {
  /** The command to run. */
  command: string;
  /** What this command does. */
  description: string;
  /** Optional deadline in seconds. */
  timeout?: number;
}) => Promise<string>
```

Available `run_code` tool `bash-command-constrained`:

Bash shape whose command field only accepts a constrained enum; the example must not render.
```ts
tools["bash-command-constrained"]: (args: {
  command: "ls" | "cat";
  description: string;
}) => Promise<string>
```

Available `run_code` tool `bash-extra-required`:

Bash shape with one required key beyond command/description; the example must not render.
```ts
tools["bash-extra-required"]: (args: {
  command: string;
  description: string;
  workdir: string;
}) => Promise<string>
```

Available `run_code` tool `mcp-external`:

An MCP-shaped tool whose parameters carry a root $schema annotation.
```ts
tools["mcp-external"]: (args: {
  query: string;
}) => Promise<string>
```

Available `run_code` tool `mcp_nested`:

An MCP-shaped tool with a $schema annotation nested inside a property.
```ts
tools.mcp_nested: (args: {
  inner: {
    value: number;
  };
}) => Promise<string>
```

Available `run_code` tool `search-index`:

Search the workspace index with a nested filter and an enum mode.
```ts
tools["search-index"]: (args: {
  /** The text to search for. */
  query: string;
  filter?: {
    pathPrefix?: string;
    mode: "exact" | "fuzzy" | "regex";
  };
}) => Promise<{
  hits: string[];
  total: number;
}>
```