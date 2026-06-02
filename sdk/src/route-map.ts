export type SdkPublicRouteMethod = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: `/${string}`;
  sdkMethod: string;
};

export const SDK_PUBLIC_ROUTE_METHODS = [
  {
    method: 'GET',
    path: '/me',
    sdkMethod: 'ShipClient.me',
  },
  {
    method: 'GET',
    path: '/documents',
    sdkMethod: 'ShipClient.documents.list',
  },
  {
    method: 'GET',
    path: '/documents/:id',
    sdkMethod: 'ShipClient.documents.get',
  },
  {
    method: 'POST',
    path: '/documents',
    sdkMethod: 'ShipClient.documents.create',
  },
  {
    method: 'POST',
    path: '/issues/:id/assign',
    sdkMethod: 'ShipClient.issues.assign',
  },
  {
    method: 'GET',
    path: '/webhooks',
    sdkMethod: 'ShipClient.webhooks.list',
  },
  {
    method: 'POST',
    path: '/webhooks',
    sdkMethod: 'ShipClient.webhooks.create',
  },
  {
    method: 'POST',
    path: '/webhooks/:id/rotate',
    sdkMethod: 'ShipClient.webhooks.rotate',
  },
  {
    method: 'GET',
    path: '/webhooks/deliveries',
    sdkMethod: 'ShipClient.webhooks.listDeliveries',
  },
  {
    method: 'POST',
    path: '/webhooks/deliveries/:id/replay',
    sdkMethod: 'ShipClient.webhooks.replayDelivery',
  },
] as const satisfies readonly SdkPublicRouteMethod[];
