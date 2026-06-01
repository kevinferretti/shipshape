import type { PublicRouteMetadata } from './publicRoute.js';

export class PublicRouteRegistry {
  private readonly routes = new Map<string, PublicRouteMetadata>();

  register(route: PublicRouteMetadata): PublicRouteMetadata {
    const key = `${route.method} ${route.path}`;

    if (this.routes.has(key)) {
      throw new Error(`Duplicate public route metadata: ${key}`);
    }

    this.routes.set(key, route);
    return route;
  }

  list(): PublicRouteMetadata[] {
    return [...this.routes.values()];
  }
}

export const publicRouteRegistry = new PublicRouteRegistry();
