export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export const defaultFetch: FetchLike = (input, init) => fetch(input, init);
