export interface HttpService {
  fetch(this: void, request: Request): Response | Promise<Response>;
}

export interface HostRouteRegistration {
  id: string;
  order?: number;
  match(this: void, pathname: string): boolean;
  fetch(this: void, request: Request): Response | Promise<Response>;
}

export interface HostHttpRoutes {
  register(this: void, route: HostRouteRegistration): () => void;
}

declare module '@workspace/runtime' {
  interface Services {
    http: HttpService;
    httpRoutes: HostHttpRoutes;
    apiRoutes: HostHttpRoutes;
  }
}
