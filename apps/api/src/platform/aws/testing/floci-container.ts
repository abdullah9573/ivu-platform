import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  CreateBucketCommand,
  PutBucketVersioningCommand,
  PutPublicAccessBlockCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { specContainerLabels } from '../../db/testing/shared-state.js';

// The local AWS emulator (Floci) for integration tests (Milestone 1 task 6):
// the same image, pinned by digest, as docker/aws-emulator, with a private,
// versioned files bucket like the init script makes. Started by the tests
// that need it, not by the global setup.

const COMPOSE = fileURLToPath(
  new URL('../../../../../../docker/aws-emulator/compose.yaml', import.meta.url),
);

/** A running emulator and its files bucket. */
export interface StartedFloci {
  readonly container: StartedTestContainer;
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
}

/** Starts Floci and creates a private, versioned bucket. */
export async function startFloci(bucket = 'ivu-test-files'): Promise<StartedFloci> {
  const image = /image: (\S+)/.exec(await readFile(COMPOSE, 'utf8'))![1]!;
  const region = 'us-east-1';
  const container = await new GenericContainer(image)
    .withUser('1001:0')
    .withEnvironment({ AWS_DEFAULT_REGION: region, FLOCI_SERVICES_UI_ENABLED: 'false' })
    .withExposedPorts(4566)
    .withWaitStrategy(Wait.forHttp('/_floci/init', 4566).forStatusCode(200))
    .withStartupTimeout(120_000)
    // Shared local runs only: labelled so the next run removes it after a
    // crash, since Ryuk stays off (review S5; shared-global-setup.ts).
    .withLabels(specContainerLabels())
    .start();
  const endpoint = `http://${container.getHost()}:${container.getMappedPort(4566)}`;
  const client = new S3Client({
    region,
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
  await client.send(new CreateBucketCommand({ Bucket: bucket }));
  await client.send(
    new PutBucketVersioningCommand({
      Bucket: bucket,
      VersioningConfiguration: { Status: 'Enabled' },
    }),
  );
  await client.send(
    new PutPublicAccessBlockCommand({
      Bucket: bucket,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        IgnorePublicAcls: true,
        BlockPublicPolicy: true,
        RestrictPublicBuckets: true,
      },
    }),
  );
  client.destroy();
  return { container, endpoint, region, bucket };
}
