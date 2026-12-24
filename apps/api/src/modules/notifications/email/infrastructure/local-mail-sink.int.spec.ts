import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { specContainerLabels } from '../../../../platform/db/testing/shared-state.js';
import { LocalMailSinkSender } from './local-mail-sink-sender.js';

// The local mail sink against the real Mailpit image of docker/mailpit
// (Milestone 1 task 7): a message sent through the adapter arrives in the
// sink with its delivery id, and nothing else is needed to read it.

const COMPOSE = fileURLToPath(
  new URL('../../../../../../../docker/mailpit/compose.yaml', import.meta.url),
);

describe('local mail sink (Mailpit, M1-7)', () => {
  let container: StartedTestContainer;
  let baseUrl: string;

  beforeAll(async () => {
    const image = /image: (\S+)/.exec(await readFile(COMPOSE, 'utf8'))![1]!;
    container = await new GenericContainer(image)
      .withUser('65534:65534')
      .withEnvironment({ MP_DISABLE_VERSION_CHECK: 'true' })
      .withExposedPorts(8025)
      .withWaitStrategy(Wait.forHttp('/readyz', 8025))
      .withStartupTimeout(120_000)
      // Shared local runs: removed by the next run after a crash (Ryuk is off).
      .withLabels(specContainerLabels())
      .start();
    baseUrl = `http://${container.getHost()}:${container.getMappedPort(8025)}`;
  });

  afterAll(async () => {
    await container?.stop();
  });

  it('delivers a message the sink shows with its delivery id header', async () => {
    const sender = new LocalMailSinkSender({ nodeEnv: 'test', baseUrl });

    const result = await sender.send({
      from: 'notifications@example.com',
      to: 'person@example.com',
      subject: 'A role was added to your IVU account',
      text: 'Hello,\n\nExample body.\n',
      deliveryId: '01900000-0000-7000-8000-0000000000d3',
      templateCode: 'identity.role_granted',
    });

    const message = (await (
      await fetch(`${baseUrl}/api/v1/message/${result.providerRef}`)
    ).json()) as {
      To: { Address: string }[];
      Subject: string;
      Text: string;
      Tags: string[];
    };
    expect(message.To.map((to) => to.Address)).toEqual(['person@example.com']);
    expect(message.Subject).toBe('A role was added to your IVU account');
    expect(message.Text).toContain('Example body.');
    expect(message.Tags).toEqual(['identity.role_granted']);
    const headers = (await (
      await fetch(`${baseUrl}/api/v1/message/${result.providerRef}/headers`)
    ).json()) as Record<string, string[]>;
    expect(headers['X-Ivu-Delivery-Id'] ?? headers['X-IVU-Delivery-Id']).toEqual([
      '01900000-0000-7000-8000-0000000000d3',
    ]);
  });

  it('refuses an invalid address as a permanent rejection', async () => {
    const sender = new LocalMailSinkSender({ nodeEnv: 'test', baseUrl });

    await expect(
      sender.send({
        from: 'notifications@example.com',
        to: 'not-an-address',
        subject: 'Subject',
        text: 'Body',
        deliveryId: '01900000-0000-7000-8000-0000000000d4',
        templateCode: 'identity.role_granted',
      }),
    ).rejects.toMatchObject({ code: 'email.rejected', retryable: false });
  });
});
