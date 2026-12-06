/**
 * @file Serverless Framework plugin that provisions an S3 bucket and a custom resource that publishes static assets to it.
 */
import { readFile } from 'node:fs/promises';
import type Serverless from 'serverless';

import type Plugin from 'serverless/classes/Plugin';

/**
 * Reads the source of the custom resource handler so it can be inlined into the CloudFormation template.
 *
 * The compiled `lambda.js` is preferred, and the TypeScript source `lambda.ts` is used when the package has not been built.
 * @returns A promise that resolves to the handler source as UTF-8 text.
 * @throws {Error} When neither `lambda.js` nor `lambda.ts` can be read.
 * @example
 * ```ts
 * const zipFile = await readLambdaSource();
 * ```
 */
async function readLambdaSource(): Promise<string> {
  try {
    return await readFile(new URL('lambda.js', import.meta.url), 'utf8');
  } catch {
    return readFile(new URL('lambda.ts', import.meta.url), 'utf8');
  }
}

export type ServeStaticMode = 'copy' | 'sync';

/** The `servestatic` block of the service's `custom` section. */
interface ServeStaticSettings {
  include?: string[];
  exclude?: string[];
  public?: boolean;
  mode?: ServeStaticMode;
}

export interface Labelled {
  label: string;
}

export enum Region {
  Us = 5,
  Ap = 3,
}

export interface Tagged<T extends string, U = string> {
  value: T;
}

export const DEFAULT_PREFIX_NAME = 'static';

export class ServeStaticBase {
  describe(): string {
    return 'base';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

/**
 * Reads the `servestatic` block of the service's `custom` section, keeping only well-typed fields.
 * @param custom - The untyped `custom` section of the service.
 * @returns The settings that were present with the expected type.
 */
function parseSettings(custom: unknown): ServeStaticSettings {
  if (!isRecord(custom) || !isRecord(custom.servestatic)) {
    return {};
  }
  const { include, exclude, public: isPublic } = custom.servestatic;
  return {
    ...(isStringArray(include) ? { include } : {}),
    ...(isStringArray(exclude) ? { exclude } : {}),
    ...(typeof isPublic === 'boolean' ? { public: isPublic } : {}),
  };
}

/** The part of a CloudFormation resource that names the Lambda code it deploys from. */
interface ResourceWithCode {
  Type: string;
  Properties?: {
    Code?: { S3Bucket?: { Ref?: string }; S3Key?: string };
  };
}

/**
 * Serverless plugin that provisions an S3 bucket and a custom resource that publishes static assets to it.
 */
class ServerlessServeStaticPlugin implements Plugin {
  public readonly hooks: Plugin.Hooks = {};
  public readonly name: string = 'serverless-servestatic-plugin';
  public readonly label: string = 'servestatic';
  public static version: string = '1';
  public readonly stage: string;

  constructor(
    private readonly serverless: Serverless,
    private readonly options: Serverless.Options,
    private readonly logging: Plugin.Logging,
    private readonly settings: ServeStaticSettings,
  ) {
    this.hooks = {
      'after:aws:package:finalize:mergeCustomProviderResources':
        this.deployStatic.bind(this),
    };
    this.stage =
      this.serverless.service.provider.stage || this.options.stage || 'dev';
    const custom: unknown = this.serverless.service.custom;
    this.settings = parseSettings(custom);
  }

  private async upload(key: 'index.html' | 'robots.txt', size?: number, force?: boolean | string): Promise<void> {
    this.logging.log.info(key);
  }

  formatKey(key: string, suffix: string): string {
    return key + suffix;
  }

  async deployStatic() {
    const zipFile = await readLambdaSource();
    const template =
      this.serverless.service.provider.compiledCloudFormationTemplate;

    // eslint-disable-next-line functional/immutable-data -- the compiled template owned by Serverless is updated in place
    template.Resources = {
      ...template.Resources,
      ServeStaticAssetsBucket: {
        Type: 'AWS::S3::Bucket',
        DeletionPolicy: 'Retain',
        Properties: {
          BucketEncryption: {
            ServerSideEncryptionConfiguration: [
              {
                ServerSideEncryptionByDefault: {
                  SSEAlgorithm: 'AES256',
                },
              },
            ],
          },
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: this.settings.public === false,
            BlockPublicPolicy: this.settings.public === false,
            IgnorePublicAcls: this.settings.public === false,
            RestrictPublicBuckets: this.settings.public === false,
          },
          VersioningConfiguration: {
            Status: 'Enabled',
          },
        },
      },
      ServeStaticLambdaRole: {
        Type: 'AWS::IAM::Role',
        Properties: {
          RoleName: `${this.serverless.service.service}-${this.stage}-servestatic-cfn-lambdarole`,
          AssumeRolePolicyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Principal: {
                  Service: 'lambda.amazonaws.com',
                },
                Action: 'sts:AssumeRole',
              },
            ],
          },
          ManagedPolicyArns: [
            'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
            'arn:aws:iam::aws:policy/AmazonS3FullAccess',
          ],
        },
      },
      ServeStaticLambdaFunction: {
        Type: 'AWS::Lambda::Function',
        Properties: {
          FunctionName: `cfn-servestatic-${this.serverless.service.service}-${this.stage}-resource`,
          Description:
            'A custom resource to deploy the static assets to the static assets bucket',
          Runtime: 'nodejs20.x',
          Architectures: ['arm64'],
          MemorySize: 512,
          Handler: 'index.handler',
          Role: {
            'Fn::GetAtt': ['ServeStaticLambdaRole', 'Arn'],
          },
          Code: {
            ZipFile: zipFile,
          },
          Timeout: 120,
          Layers: [
            'arn:aws:lambda:us-east-1:188628773952:layer:adm-zip-layer:7',
          ],
        },
      },
      ServeStaticAllowCloudfront: {
        Type: 'AWS::CloudFront::OriginAccessControl',
        Properties: {
          OriginAccessControlConfig: {
            Name: `${this.serverless.service.service}-${this.stage}-servestatic-oac`,
            OriginAccessControlOriginType: 's3',
            SigningBehavior: 'always',
            SigningProtocol: 'sigv4',
            Description: {
              // eslint-disable-next-line no-template-curly-in-string -- CloudFormation expands this substitution itself
              'Fn::Sub': 'OAI for S3 bucket ${ServeStaticAssetsBucket}',
            },
          },
        },
      },
      [`StaticAssetsCustomResource`]: {
        Type: 'Custom::UnzipResource',
        Properties: {
          ServiceToken: {
            'Fn::GetAtt': ['ServeStaticLambdaFunction', 'Arn'],
          },
          SourceBucket: { Ref: 'ServerlessDeploymentBucket' },
          SourceKeys: Object.entries(
            template.Resources as Record<string, ResourceWithCode>,
          )
            .filter(([, resource]) => resource.Type === 'AWS::Lambda::Function')
            .filter(
              ([, resource]) =>
                resource.Properties?.Code?.S3Bucket?.Ref ===
                'ServerlessDeploymentBucket',
            )
            .map(([, resource]) => resource.Properties?.Code?.S3Key)
            .filter((key): key is string => key !== undefined)
            .filter((key, index, keys) => keys.indexOf(key) === index),
          DestinationBucket: {
            Ref: 'ServeStaticAssetsBucket',
          },
          IncludePatterns: this.settings.include ?? [],
          ExcludePatterns: this.settings.exclude ?? [],
        },
      },
    };

    this.logging.log.success('Added configuration to deploy static assets');
  }
}

export default ServerlessServeStaticPlugin;
