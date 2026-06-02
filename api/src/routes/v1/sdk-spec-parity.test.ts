import { describe, expect, it } from 'vitest';
import { SDK_PUBLIC_ROUTE_METHODS } from '@ship/sdk';
import { publicRouteRegistry } from '../../platform/openapi/publicRegistry.js';
import './index.js';

describe('SDK public route parity', () => {
  it('confirms every MVP public resource route has an SDK method', () => {
    const sdkRoutes = new Map(
      SDK_PUBLIC_ROUTE_METHODS.map((route) => [`${route.method} ${route.path}`, route.sdkMethod])
    );

    const mvpRoutes = publicRouteRegistry
      .list()
      .filter((route) => route.authRequired);

    expect(mvpRoutes.map((route) => `${route.method} ${route.path}`).sort()).toEqual(
      [...sdkRoutes.keys()].sort()
    );

    for (const route of mvpRoutes) {
      expect(sdkRoutes.get(`${route.method} ${route.path}`)).toMatch(/^ShipClient\./);
    }
  });
});
