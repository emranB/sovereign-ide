import { createServer as httpServer } from "node:http";

export function createServer({ file }) {
  return httpServer((_request, response) => response.writeHead(501).end());
}
