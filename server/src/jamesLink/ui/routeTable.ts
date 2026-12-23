import type { Router } from 'express';

/** Express 4 keeps its routes here; the gateway asks the real router which route a path reaches, so its answer cannot differ from the dispatch. */
interface Layer { regexp: RegExp & { fast_slash?: boolean }; keys: { name: string | number }[]; handle: { stack?: Layer[] }; route?: { path: string | string[]; methods: Record<string, boolean> } }
const stackOf = (router: Router) => (router as unknown as { stack: Layer[] }).stack;

export interface RouteMatch { method: string; path: string; params: Record<string, string> }

const mountPath = (layer: Layer) => (layer.regexp.fast_slash ? '' : layer.regexp.source.replace(/^\^/, '').replace('\\/?(?=\\/|$)', '').replace(/\\(.)/g, '$1'));
const routeName = (layer: Layer, base: string) => `${base}${String(layer.route!.path)}`;

/** Every route in the router, in registration order, as "METHOD path". */
export function listRoutes(router: Router): { method: string; path: string }[] {
  const out: { method: string; path: string }[] = [];
  const walk = (stack: Layer[], base: string) => {
    for (const layer of stack) {
      if (layer.route) for (const method of Object.keys(layer.route.methods)) out.push({ method: method.toUpperCase(), path: routeName(layer, base) });
      else if (layer.handle.stack) walk(layer.handle.stack, base + mountPath(layer));
    }
  };
  walk(stackOf(router), '');
  return out;
}

/** The first route Express would run for this method and path. */
export function matchRoute(router: Router, method: string, pathname: string): RouteMatch | null {
  const find = (stack: Layer[], rest: string, base: string): RouteMatch | null => {
    for (const layer of stack) {
      const hit = layer.regexp.fast_slash ? [''] : layer.regexp.exec(rest);
      if (!hit) continue;
      if (layer.route) {
        if (!layer.route.methods[method.toLowerCase()] && !layer.route.methods._all) continue;
        const params: Record<string, string> = {};
        try { layer.keys.forEach((key, i) => { const v = hit[i + 1]; if (v !== undefined) params[String(key.name)] = decodeURIComponent(v); }); } catch { return null; }
        return { method, path: routeName(layer, base), params };
      }
      if (!layer.handle.stack) continue;
      const matched = layer.regexp.fast_slash ? '' : hit[0]!;
      const next = rest.slice(matched.length);
      if (next && matched && next[0] !== '/') continue;
      const found = find(layer.handle.stack, next || '/', base + mountPath(layer));
      if (found) return found;
    }
    return null;
  };
  return find(stackOf(router), pathname, '');
}
