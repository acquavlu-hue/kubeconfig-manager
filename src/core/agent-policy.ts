const reads = ['get', 'list', 'watch'];

// Keep this list explicit. No Secrets, ConfigMaps, RBAC, pod subresources or CRDs.
export const agentRules = [
  { apiGroups: [''], resources: ['pods', 'services', 'endpoints', 'events', 'persistentvolumeclaims', 'replicationcontrollers'], verbs: reads },
  { apiGroups: ['apps'], resources: ['deployments', 'replicasets', 'statefulsets', 'daemonsets'], verbs: reads },
  { apiGroups: ['batch'], resources: ['jobs', 'cronjobs'], verbs: reads },
  { apiGroups: ['events.k8s.io'], resources: ['events'], verbs: reads },
  { apiGroups: ['networking.k8s.io'], resources: ['ingresses', 'networkpolicies'], verbs: reads },
  { apiGroups: ['discovery.k8s.io'], resources: ['endpointslices'], verbs: reads },
  { apiGroups: ['metrics.k8s.io'], resources: ['pods'], verbs: ['get', 'list'] },
  { apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
];

const defaultClusterRoles = new Set(['system:basic-user', 'system:discovery', 'system:public-info-viewer', 'system:service-account-issuer-discovery']);
const discoveryUrls = new Set([
  '/api', '/api/*', '/apis', '/apis/*', '/healthz', '/livez', '/readyz', '/openapi', '/openapi/*', '/version', '/version/',
  '/.well-known/openid-configuration', '/.well-known/openid-configuration/', '/openid/v1/jwks', '/openid/v1/jwks/',
]);

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Risposta Kubernetes non valida.');
  return value as Record<string, unknown>;
}
function records(value: unknown) {
  if (!Array.isArray(value)) throw new Error('Lista Kubernetes non valida.');
  return value.map(record);
}
function strings(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.some(item => typeof item !== 'string')) throw new Error('Regola Kubernetes non valida.');
  return value as string[];
}

function checkResourceRule(rule: Record<string, unknown>, allowNamespaceReads: boolean): void {
  for (const group of strings(rule.apiGroups)) for (const resource of strings(rule.resources)) for (const verb of strings(rule.verbs)) {
    const selfReview = verb === 'create' && (
      (group === 'authorization.k8s.io' && ['selfsubjectaccessreviews', 'selfsubjectrulesreviews'].includes(resource)) ||
      (group === 'authentication.k8s.io' && resource === 'selfsubjectreviews')
    );
    const allowed = allowNamespaceReads && agentRules.some(candidate => candidate.apiGroups.includes(group) && candidate.resources.includes(resource) && candidate.verbs.includes(verb));
    if (!selfReview && !allowed) throw new Error('L’identità agente riceve permessi aggiuntivi dal cluster.');
  }
}
function checkDiscoveryRule(rule: Record<string, unknown>): void {
  if (strings(rule.verbs).some(verb => verb !== 'get') || strings(rule.nonResourceURLs).some(url => !discoveryUrls.has(url))) {
    throw new Error('Il cluster concede accesso aggiuntivo agli endpoint globali.');
  }
}

export function applicableClusterRoles(clusterBindings: unknown, namespaceBindings: unknown, id: string, namespace: string): string[] {
  const username = `system:serviceaccount:${namespace}:${id}`;
  const groups = new Set(['system:authenticated', 'system:serviceaccounts', `system:serviceaccounts:${namespace}`]);
  const matches = (binding: Record<string, unknown>) => records(binding.subjects ?? []).some(subject =>
    (subject.kind === 'ServiceAccount' && subject.name === id && (subject.namespace || record(binding.metadata).namespace) === namespace) ||
    (subject.kind === 'User' && subject.name === username) || (subject.kind === 'Group' && groups.has(String(subject.name))));

  for (const binding of records(record(namespaceBindings).items).filter(matches)) {
    const metadata = record(binding.metadata);
    const role = record(binding.roleRef);
    if (metadata.name !== id || metadata.namespace !== namespace || role.kind !== 'Role' || role.name !== id) {
      throw new Error('L’identità eredita un RoleBinding aggiuntivo. Verifica i gruppi del ServiceAccount.');
    }
  }
  const roles = new Set<string>();
  for (const binding of records(record(clusterBindings).items).filter(matches)) {
    const role = record(binding.roleRef);
    if (role.kind !== 'ClusterRole' || typeof role.name !== 'string' || !defaultClusterRoles.has(role.name)) {
      throw new Error('L’identità eredita un ClusterRoleBinding aggiuntivo. Verifica i gruppi del ServiceAccount.');
    }
    roles.add(role.name);
  }
  return [...roles];
}

export function verifyDiscoveryRole(result: unknown): void {
  for (const rule of records(record(result).rules ?? [])) {
    if (rule.nonResourceURLs) checkDiscoveryRule(rule);
    if (rule.resources) checkResourceRule(rule, false);
  }
}

export function verifyAgentRules(result: unknown): void {
  const status = record(record(result).status);
  if (status.incomplete !== false || status.evaluationError) throw new Error('Kubernetes non ha restituito una verifica completa dei permessi.');
  const rules = records(status.resourceRules ?? []);
  rules.forEach(rule => checkResourceRule(rule, true));
  records(status.nonResourceRules ?? []).forEach(checkDiscoveryRule);
  if (!rules.some(rule => strings(rule.apiGroups).includes('') && strings(rule.resources).includes('pods') && strings(rule.verbs).includes('get') && !(rule.resourceNames as unknown[] | undefined)?.length)) {
    throw new Error('Il nuovo ServiceAccount non può leggere i pod del namespace.');
  }
}
