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
] as const satisfies readonly SdkPublicRouteMethod[];
