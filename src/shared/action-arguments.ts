import type { SessionRequest } from './operations';

export const RESOURCE_TYPES = ['pods', 'services', 'deployments', 'statefulsets', 'daemonsets', 'jobs', 'cronjobs', 'configmaps', 'persistentvolumeclaims', 'namespaces', 'nodes'] as const;
function identifier(value: unknown, label: string, required = false): string {
  if (value === undefined || value === '') { if (required) throw new Error(`${label} richiesto.`); return ''; }
  if (typeof value !== 'string' || value.length > 253 || !/^[a-z0-9][a-z0-9.-]*$/.test(value)) throw new Error(`${label} non valido.`);
  return value;
}
export function namespaceValue(value: unknown): string {
  const namespace = identifier(value, 'Namespace');
  if (namespace && (namespace.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(namespace))) throw new Error('Namespace non valido.');
  return namespace;
}
export function quickArguments(request: SessionRequest): string[] {
  const resource = request.resource || 'pods';
  if (!RESOURCE_TYPES.includes(resource as typeof RESOURCE_TYPES[number])) throw new Error('Tipo di risorsa non supportato.');
  switch (request.action) {
    case 'resources': return ['get', resource, '-o', 'wide'];
    case 'describe': return ['describe', resource, identifier(request.name, 'Nome risorsa', true)];
    case 'events': return ['get', 'events', '--sort-by=.metadata.creationTimestamp'];
    case 'logs': {
      const tail = request.tail ?? 200;
      if (!Number.isInteger(tail) || tail < 1 || tail > 10000) throw new Error('Numero righe log: da 1 a 10000.');
      const container = identifier(request.container, 'Container');
      return ['logs', identifier(request.name, 'Nome pod', true), `--tail=${tail}`, '--timestamps=true',
        ...(container ? ['--container', container] : []), ...(request.follow === true ? ['--follow=true'] : [])];
    }
    case 'top': {
      if (!['pods', 'nodes'].includes(resource)) throw new Error('Top supporta pod e nodi.');
      return ['top', resource];
    }
    default: throw new Error('Azione non supportata.');
  }
}

