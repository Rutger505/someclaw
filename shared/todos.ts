// GET /someclaw/todos: open GitHub issues across Rutger's repos (server/todos.ts), grouped per repo.
export type TodoLabel = { name: string; /** hex without '#', from GitHub */ color: string };

export type Todo = {
  number: number;
  title: string;
  url: string;
  updatedAt: string;
  labels: TodoLabel[];
  assignees: string[];
};

/** Issues newest updated first; repos sorted by their newest issue. */
export type TodoRepo = { repo: string; updatedAt: string; issues: Todo[] };

export type Todos = {
  /** When gh was run (ISO). */
  at: string;
  total: number;
  /** total hit the search limit: there may be more. */
  truncated: boolean;
  repos: TodoRepo[];
};
