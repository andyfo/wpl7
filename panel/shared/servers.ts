// @docs servers/recover
/**
 * Why a server that answers keeps the panel out, read from its last error: it refused the panel's SSH
 * key ('key'), or it showed another SSH host key than the panel pinned ('hostKey'). A panel installed
 * again has a new key, which the servers it had do not know until it is added there; a reinstalled
 * server has a new host key, and so does another machine at its address. Either way the server is
 * up, and its sites may still run there: it is not one to recover sites from (services/recovery.ts)
 * until someone has looked.
 */
export function shutOut(error: string | null | undefined): 'key' | 'hostKey' | null {
  if (/All configured authentication methods failed/i.test(error ?? '')) return 'key';
  if (/Host key for \S+ changed/.test(error ?? '')) return 'hostKey';
  return null;
}

/** Whether the server refused the panel's SSH key (shutOut). */
export function refusesPanelKey(error: string | null | undefined): boolean {
  return shutOut(error) === 'key';
}
