import { mkdirSync, writeFileSync } from 'node:fs';

type Who = 'alice' | 'bob' | 'public';

interface Step {
  name: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string; // after /api/v1; may contain {{variables}} and a ?query
  as?: Who; // whose token to send (default alice)
  root?: boolean; // path is relative to the server root instead of /api/v1
  body?: unknown;
  expect: number; // expected HTTP status
  save?: Record<string, string>; // collection variable -> JavaScript expression using `json`
  before?: string[]; // pre-request script lines
}

const PASSWORD = 'correct-horse-battery';

const STEPS: Step[] = [
  {
    name: '1. Register Alice',
    method: 'POST', path: '/auth/register', as: 'public', expect: 201,
    before: ["pm.collectionVariables.set('aliceEmail', 'alice+' + Date.now() + '@example.com');"],
    body: { email: '{{aliceEmail}}', password: PASSWORD, name: 'Alice' },
    save: { accessToken: 'json.accessToken', refreshToken: 'json.refreshToken', aliceId: 'json.user.id' },
  },
  {
    name: '2. Register Bob',
    method: 'POST', path: '/auth/register', as: 'public', expect: 201,
    before: ["pm.collectionVariables.set('bobEmail', 'bob+' + Date.now() + '@example.com');"],
    body: { email: '{{bobEmail}}', password: PASSWORD, name: 'Bob' },
    save: { bobToken: 'json.accessToken', bobId: 'json.user.id' },
  },
  {
    name: '3. Alice creates an organization (she becomes OWNER)',
    method: 'POST', path: '/orgs', expect: 201,
    body: { name: 'Acme Inc' },
    save: { orgId: 'json.id' },
  },
  {
    name: '4. Alice adds Bob as a VIEWER',
    method: 'POST', path: '/orgs/{{orgId}}/members', expect: 201,
    body: { email: '{{bobEmail}}', role: 'VIEWER' },
  },
  {
    name: '5. Alice creates a project',
    method: 'POST', path: '/orgs/{{orgId}}/projects', expect: 201,
    body: { name: 'Website' },
    save: { projectId: 'json.id' },
  },
  {
    name: '6. Alice creates a task assigned to herself',
    method: 'POST', path: '/orgs/{{orgId}}/tasks', expect: 201,
    body: {
      projectId: '{{projectId}}',
      title: 'Write the launch post',
      priority: 'HIGH',
      assigneeId: '{{aliceId}}',
      dueDate: '2030-01-01',
    },
    save: { taskId: 'json.id' },
  },
  {
    name: '7. List tasks with filters and cursor pagination',
    method: 'GET', path: '/orgs/{{orgId}}/tasks?status=TODO&assignee=me&limit=5', expect: 200,
  },
  {
    name: '8. Mark the task done',
    method: 'PATCH', path: '/orgs/{{orgId}}/tasks/{{taskId}}', expect: 200,
    body: { status: 'DONE' },
  },
  {
    name: '9. Comment on the task',
    method: 'POST', path: '/orgs/{{orgId}}/tasks/{{taskId}}/comments', expect: 201,
    body: { body: 'Shipped!' },
  },
  {
    name: '10. Read the audit trail (shows who changed what, before and after)',
    method: 'GET', path: '/orgs/{{orgId}}/audit-logs?entityType=task', expect: 200,
  },
  {
    name: '11. A VIEWER cannot create tasks (403)',
    method: 'POST', path: '/orgs/{{orgId}}/tasks', as: 'bob', expect: 403,
    body: { projectId: '{{projectId}}', title: 'Not allowed' },
  },
  {
    name: '12. Bob creates his own organization',
    method: 'POST', path: '/orgs', as: 'bob', expect: 201,
    body: { name: 'Bob Co' },
    save: { otherOrgId: 'json.id' },
  },
  {
    name: "13. Alice cannot see Bob's organization (404, tenant isolation)",
    method: 'GET', path: '/orgs/{{otherOrgId}}', expect: 404,
  },
  {
    name: '14. Rotate the refresh token',
    method: 'POST', path: '/auth/refresh', as: 'public', expect: 200,
    before: ["pm.collectionVariables.set('oldRefreshToken', pm.collectionVariables.get('refreshToken'));"],
    body: { refreshToken: '{{refreshToken}}' },
    save: { accessToken: 'json.accessToken', refreshToken: 'json.refreshToken' },
  },
  {
    name: '15. Reusing the old refresh token is refused (401, reuse detection)',
    method: 'POST', path: '/auth/refresh', as: 'public', expect: 401,
    body: { refreshToken: '{{oldRefreshToken}}' },
  },
  {
    name: '16. Health check',
    method: 'GET', path: '/health', root: true, as: 'public', expect: 200,
  },
];

function buildItem(step: Step) {
  const who = step.as ?? 'alice';
  const prefix = step.root ? '' : '/api/v1';
  const [pathPart, queryPart] = step.path.split('?');
  const query = queryPart
    ? queryPart.split('&').map((pair) => {
        const [key, value = ''] = pair.split('=');
        return { key, value };
      })
    : undefined;

  const tests = [`pm.test('Status is ${step.expect}', () => pm.response.to.have.status(${step.expect}));`];
  if (step.save) {
    tests.push('const json = pm.response.json();');
    for (const [variable, expression] of Object.entries(step.save)) {
      tests.push(`pm.collectionVariables.set('${variable}', ${expression});`);
    }
  }

  const token = who === 'bob' ? '{{bobToken}}' : '{{accessToken}}';
  return {
    name: step.name,
    event: [
      ...(step.before ? [{ listen: 'prerequest', script: { type: 'text/javascript', exec: step.before } }] : []),
      { listen: 'test', script: { type: 'text/javascript', exec: tests } },
    ],
    request: {
      method: step.method,
      header: step.body === undefined ? [] : [{ key: 'Content-Type', value: 'application/json' }],
      ...(step.body === undefined
        ? {}
        : {
            body: {
              mode: 'raw',
              raw: JSON.stringify(step.body, null, 2),
              options: { raw: { language: 'json' } },
            },
          }),
      auth:
        who === 'public'
          ? { type: 'noauth' }
          : { type: 'bearer', bearer: [{ key: 'token', value: token, type: 'string' }] },
      url: {
        raw: `{{baseUrl}}${prefix}${step.path}`,
        host: ['{{baseUrl}}'],
        path: `${prefix}${pathPart}`.split('/').filter(Boolean),
        ...(query ? { query } : {}),
      },
    },
  };
}

const collection = {
  info: {
    name: 'TaskHub API: quick tour',
    description:
      'A guided walkthrough that proves the main claims: tenant isolation, roles, audit trail and ' +
      'refresh-token reuse detection. Run the folder top to bottom. Each request asserts its status code ' +
      'and passes tokens and ids to the next one. For every endpoint, import {{baseUrl}}/openapi.json instead.',
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  variable: [{ key: 'baseUrl', value: 'http://localhost:3000' }],
  auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{accessToken}}', type: 'string' }] },
  item: STEPS.map(buildItem),
};

mkdirSync('postman', { recursive: true });
writeFileSync('postman/taskhub-tour.postman_collection.json', JSON.stringify(collection, null, 2));
console.log(`Wrote postman/taskhub-tour.postman_collection.json (${STEPS.length} requests)`);