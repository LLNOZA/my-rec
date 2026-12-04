// cloudflare:workers の最小限の型（tsc で確かめるためだけ）。実体は Workers が用意する。
declare module "cloudflare:workers" {
  export abstract class DurableObject<E = unknown> {
    constructor(ctx: never, env: E);
    protected env: E;
  }
}
