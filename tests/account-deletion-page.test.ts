const create = jest.fn(async (args: { data: Record<string, unknown> }) => ({
  id: 'case1',
  ...args.data,
}));
const eventCreate = jest.fn(async () => ({}));

jest.mock('@app/shared/prisma', () => ({
  __esModule: true,
  default: {
    supportCase: { create },
    supportCaseEvent: { create: eventCreate },
  },
}));
jest.mock('../src/app/modules/supportCases/supportCase.assign', () => ({
  ...jest.requireActual('../src/app/modules/supportCases/supportCase.assign'),
  autoAssignSafe: jest.fn(),
}));
jest.mock('../src/app/modules/supportCases/supportCase.merge', () => ({
  ...jest.requireActual('../src/app/modules/supportCases/supportCase.merge'),
  detectDuplicatesSafe: jest.fn(),
}));
jest.mock(
  '../src/app/modules/supportCases/supportCase.followUp.service',
  () => ({
    ...jest.requireActual(
      '../src/app/modules/supportCases/supportCase.followUp.service',
    ),
    detectRepeatContactSafe: jest.fn(),
  }),
);
jest.mock('../src/app/modules/supportCases/supportCase.slaConfig', () => ({
  ...jest.requireActual(
    '../src/app/modules/supportCases/supportCase.slaConfig',
  ),
  dueFor: jest.fn(async () => ({})),
}));

import request from 'supertest';
import app from '../src/app';

const send = (body: Record<string, string>) =>
  request(app).post('/delete-account').type('form').send(body);

describe('/delete-account', () => {
  beforeEach(() => jest.clearAllMocks());

  // One test, in order: the limiter counts every POST from this client.
  it('shows the page, validates, opens a case and limits requests', async () => {
    const page = await request(app).get('/delete-account');
    expect(page.status).toBe(200);
    expect(page.text).toContain('required by law');

    const bad = await send({ contact: '<script>x</script>' });
    expect(bad.status).toBe(400);
    expect(bad.text).not.toContain('<script>');
    expect((await send({})).status).toBe(400);
    expect(
      (await send({ contact: 'a@b.co', message: 'x'.repeat(1001) })).status,
    ).toBe(400);
    expect(create).not.toHaveBeenCalled();

    const ok = await send({
      contact: 'Ama@Example.com',
      message: 'Please',
      extra: 'no',
    });
    expect(ok.status).toBe(200);
    expect(ok.text).toContain('Thank you');
    expect(create.mock.calls[0][0].data).toMatchObject({
      category: 'account_deletion',
      channel: 'email',
      requesterId: null,
      requesterEmail: 'ama@example.com',
      requesterPhone: null,
    });
    expect(create.mock.calls[0][0].data).not.toHaveProperty('extra');

    await send({ contact: '024 000 0201' });
    expect(create.mock.calls[1][0].data).toMatchObject({
      channel: 'phone',
      requesterPhone: '+233240000201',
    });

    expect((await send({ contact: 'a@b.co' })).status).toBe(429);
    expect(create).toHaveBeenCalledTimes(2);
  });
});
