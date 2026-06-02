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
    method: 'GET',
    path: '/issues',
    sdkMethod: 'ShipClient.issues.list',
  },
  {
    method: 'GET',
    path: '/issues/:id',
    sdkMethod: 'ShipClient.issues.get',
  },
  {
    method: 'POST',
    path: '/issues',
    sdkMethod: 'ShipClient.issues.create',
  },
  {
    method: 'PATCH',
    path: '/issues/:id',
    sdkMethod: 'ShipClient.issues.update',
  },
  {
    method: 'PATCH',
    path: '/issues/:id/status',
    sdkMethod: 'ShipClient.issues.updateStatus',
  },
  {
    method: 'POST',
    path: '/issues/:id/assign',
    sdkMethod: 'ShipClient.issues.assign',
  },
  {
    method: 'GET',
    path: '/sprints',
    sdkMethod: 'ShipClient.sprints.list',
  },
  {
    method: 'GET',
    path: '/sprints/:id',
    sdkMethod: 'ShipClient.sprints.get',
  },
  {
    method: 'POST',
    path: '/sprints/:id/start',
    sdkMethod: 'ShipClient.sprints.start',
  },
  {
    method: 'POST',
    path: '/sprints/:id/complete',
    sdkMethod: 'ShipClient.sprints.complete',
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
    method: 'PATCH',
    path: '/webhooks/:id',
    sdkMethod: 'ShipClient.webhooks.update',
  },
  {
    method: 'DELETE',
    path: '/webhooks/:id',
    sdkMethod: 'ShipClient.webhooks.delete',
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
