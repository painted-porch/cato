/** The port the dev server asks for when config.json names none. */
export const DEFAULT_PORT = 5847

/**
 * Pick the dashboard dev server's port out of Cato's config.json.
 *
 * config.json is the one place the port is written down. The `cato`
 * launcher reads the same file, so the address it prints and the address
 * Vite serves come from one value.
 *
 * @param config - the parsed contents of config.json
 * @returns `frontend.port` when it is a usable TCP port, else DEFAULT_PORT
 */
export function frontendPort(config: unknown): number {
  const port = (config as { frontend?: { port?: unknown } } | null)?.frontend
    ?.port
  return typeof port === 'number' &&
    Number.isInteger(port) &&
    port > 0 &&
    port < 65536
    ? port
    : DEFAULT_PORT
}
