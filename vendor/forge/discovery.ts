/** The hosts one dispatch reads: the identity a plugin's answer names, and the claim that selected it. */
export interface DispatchHosts {
  /** The repository host the plugin's answer must name, which a `resolve` retains. */
  repository: string;
  /** The claim whose plugin and credential serve the request. */
  selected: string;
  /** Whether the remote's authority is a declared alias, so its answer names the canonical host. */
  aliased: boolean;
}
