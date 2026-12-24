import { RequestMethod, type INestApplicationContext } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants.js';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum.js';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { ProblemSchema } from '@ivu/contracts';
import * as z from 'zod';
import { RouteAudienceMetadata } from '../auth/auth.decorators.js';
import { IdempotentMetadata } from '../idempotency/idempotency.interceptor.js';
import { ApiRouteMetadata, type ApiRouteContract } from './api-contract.js';
import { acceptsFormBody } from './body-limit.js';

// The OpenAPI 3.1 document of the API (architecture: "Zod schemas ->
// OpenAPI"; Milestone 0 task 14). Built from the same declarations the
// server enforces: the Zod DTOs of @Body(), @Query() and @Param(), the
// @ApiRoute() success contract, @PublicRoute() and @Idempotent(). The
// document is not served by the API; a test keeps it as a reviewed file
// (apps/api/openapi/openapi.json) that the web app and reviewers read.
// Building it fails on a route without a contract or with an untyped body,
// query or path, so every route ships with a schema.

/** What the builder needs to know about the global route prefix (configureApiApp). */
export interface OpenApiOptions {
  readonly prefix: string;
  /** Controller paths served without the prefix (the health probe). */
  readonly excludeFromPrefix: readonly string[];
}

/** Thrown when a route cannot be described: a missing contract or an untyped input. */
export class OpenApiContractError extends Error {
  override readonly name = 'OpenApiContractError';
}

type JsonSchema = Record<string, unknown>;

interface RouteArgument {
  readonly index: number;
  readonly data?: unknown;
}

const STANDARD_ERRORS = [400, 429, 500] as const;

function jsonSchema(schema: z.ZodType, io: 'input' | 'output'): JsonSchema {
  const result = z.toJSONSchema(schema, { target: 'draft-2020-12', io }) as JsonSchema;
  delete result.$schema;
  return result;
}

function joinPath(...parts: readonly string[]): string {
  const joined = parts
    .flatMap((part) => part.split('/'))
    .filter((segment) => segment.length > 0)
    .map((segment) => (segment.startsWith(':') ? `{${segment.slice(1)}}` : segment))
    .join('/');
  return `/${joined}`;
}

/** A nestjs-zod DTO class: createZodDto() sets `isZodDto` and `schema` on it. */
function isZodDto(type: unknown): type is { readonly schema: z.ZodType } {
  return (
    typeof type === 'function' &&
    (type as { isZodDto?: unknown }).isZodDto === true &&
    (type as { schema?: unknown }).schema instanceof z.ZodType
  );
}

function dtoSchema(type: unknown, where: string): z.ZodType {
  if (!isZodDto(type)) {
    throw new OpenApiContractError(`${where} has no Zod DTO (createZodDto); every input needs one`);
  }
  return type.schema;
}

function objectParameters(schema: JsonSchema, location: 'query' | 'path'): JsonSchema[] {
  const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
  const required = new Set((schema.required ?? []) as string[]);
  return Object.entries(properties).map(([name, property]) => ({
    name,
    in: location,
    required: location === 'path' || required.has(name),
    schema: property,
  }));
}

/**
 * The operation id prefix of a controller: its class name without
 * `Controller`, or its static `operationGroup` when it has one, so routes
 * moved into a second controller keep their published operation ids.
 */
function operationGroup(controller: { readonly name: string }): string {
  const group = (controller as { operationGroup?: unknown }).operationGroup;
  return typeof group === 'string' ? group : controller.name.replace(/Controller$/, '');
}

/** What the inputs of one route are read from. */
interface RouteSource {
  readonly where: string;
  readonly controller: object;
  readonly prototype: object;
  readonly name: string;
  readonly config: unknown;
  readonly idempotent: boolean;
}

/** The route's parameters and request body, from its whole-DTO arguments. */
function routeInputs(route: RouteSource): {
  parameters: JsonSchema[];
  requestBody: JsonSchema | undefined;
} {
  const { where, controller, prototype, name, config } = route;
  const argumentsMetadata = (Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, name) ??
    {}) as Record<string, RouteArgument>;
  const parameterTypes = (Reflect.getMetadata('design:paramtypes', prototype, name) ??
    []) as unknown[];
  const parameters: JsonSchema[] = [];
  let requestBody: JsonSchema | undefined;
  for (const [key, argument] of Object.entries(argumentsMetadata)) {
    const type = Number(key.split(':')[0]);
    const isInput =
      type === RouteParamtypes.BODY ||
      type === RouteParamtypes.QUERY ||
      type === RouteParamtypes.PARAM;
    if (isInput && argument.data !== undefined) {
      throw new OpenApiContractError(`${where} reads one field of an input; use a whole DTO`);
    }
    const declared = parameterTypes[argument.index];
    if (type === RouteParamtypes.BODY) {
      const schema = jsonSchema(dtoSchema(declared, `${where} body`), 'input');
      const media = acceptsFormBody(config)
        ? 'application/x-www-form-urlencoded'
        : 'application/json';
      requestBody = { required: true, content: { [media]: { schema } } };
    } else if (type === RouteParamtypes.QUERY) {
      const schema = jsonSchema(dtoSchema(declared, `${where} query`), 'input');
      parameters.push(...objectParameters(schema, 'query'));
    } else if (type === RouteParamtypes.PARAM) {
      const schema = jsonSchema(dtoSchema(declared, `${where} path`), 'input');
      parameters.push(...objectParameters(schema, 'path'));
    }
  }
  if (route.idempotent) {
    parameters.push({
      name: 'Idempotency-Key',
      in: 'header',
      required: true,
      schema: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{8,128}$' },
    });
  }
  return { parameters, requestBody };
}

/** The route's success response and its problem responses, sorted by status. */
function routeResponses(
  contract: ApiRouteContract,
  isPublic: boolean,
  hasBody: boolean,
): Record<string, JsonSchema> {
  const errors = [
    ...STANDARD_ERRORS,
    ...(isPublic ? [] : [401]),
    ...(hasBody ? [413, 415] : []),
    ...(contract.errors ?? []),
  ];
  const responses: Record<string, JsonSchema> = {
    [String(contract.status)]:
      contract.response === undefined
        ? { description: 'Success' }
        : {
            description: 'Success',
            content: {
              'application/json': { schema: jsonSchema(contract.response, 'output') },
            },
          },
  };
  for (const status of [...new Set(errors)].sort((a, b) => a - b)) {
    responses[String(status)] = { $ref: '#/components/responses/Problem' };
  }
  return responses;
}

/** The OpenAPI document around the sorted paths. */
function documentFor(sortedPaths: Record<string, unknown>): JsonSchema {
  return {
    openapi: '3.1.0',
    info: {
      title: 'IVU API',
      version: '1',
      description:
        'Generated from the route contracts (apps/api/src/platform/http/openapi.ts); do not edit by hand.',
    },
    paths: sortedPaths,
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
      responses: {
        Problem: {
          description: 'An error (RFC 9457 problem details)',
          content: { 'application/problem+json': { schema: jsonSchema(ProblemSchema, 'output') } },
        },
      },
    },
  };
}

/** The route's published path: under the global prefix unless its controller is excluded. */
function publishedPath(options: OpenApiOptions, base: string, routePath: string): string {
  const prefixed = !options.excludeFromPrefix.includes(base.replace(/^\/+|\/+$/g, ''));
  return prefixed ? joinPath(options.prefix, base, routePath) : joinPath(base, routePath);
}

/**
 * The route's operation id, refused when another controller class already
 * owns it (a shared operationGroup never takes another class's ids).
 */
function claimOperationId(
  owners: Map<string, string>,
  controller: { readonly name: string },
  name: string,
): string {
  const where = `${controller.name}.${name}`;
  const operationId = `${operationGroup(controller)}.${name}`;
  const owner = owners.get(operationId);
  if (owner !== undefined && owner !== controller.name) {
    throw new OpenApiContractError(`${where} repeats operation id ${operationId}`);
  }
  owners.set(operationId, controller.name);
  return operationId;
}

/** Builds the OpenAPI document from every controller of the application. */
export function buildOpenApiDocument(
  app: INestApplicationContext,
  options: OpenApiOptions,
): JsonSchema {
  const discovery = app.get(DiscoveryService);
  const scanner = app.get(MetadataScanner);
  const reflector = app.get(Reflector);
  const paths: Record<string, Record<string, JsonSchema>> = {};
  // A shared operationGroup must never let a second controller class take
  // another's ids. Ids by class name keep their old rule: two modules'
  // controllers with the same class name (ApplicantApplicationsController)
  // already shared them before operationGroup existed.
  const operationOwners = new Map<string, string>();

  for (const wrapper of discovery.getControllers()) {
    const instance = wrapper.instance as object | undefined;
    if (instance === undefined || instance === null) continue;
    const controller = instance.constructor;
    const prototype = Object.getPrototypeOf(instance) as object;
    const base = (Reflect.getMetadata(PATH_METADATA, controller) as string | undefined) ?? '';
    for (const name of scanner.getAllMethodNames(prototype)) {
      const handler = (prototype as Record<string, unknown>)[name] as object;
      const routePath = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      if (routePath === undefined || method === undefined) continue;
      const where = `${controller.name}.${name}`;
      const contract = reflector.get(ApiRouteMetadata, handler as never);
      if (contract === undefined) {
        throw new OpenApiContractError(`${where} has no @ApiRoute() contract`);
      }
      const path = publishedPath(options, base, routePath);
      const isPublic =
        reflector.getAllAndOverride(RouteAudienceMetadata, [handler, controller] as never) ===
        'public';
      const config = Reflect.getMetadata('__fastify_route_config__', handler) as unknown;

      const { parameters, requestBody } = routeInputs({
        where,
        controller,
        prototype,
        name,
        config,
        idempotent: reflector.get(IdempotentMetadata, handler as never) === true,
      });

      const responses = routeResponses(contract, isPublic, requestBody !== undefined);
      const operationId = claimOperationId(operationOwners, controller, name);
      const operation: JsonSchema = {
        operationId,
        summary: contract.summary,
        security: isPublic ? [] : [{ bearerAuth: [] }],
        ...(parameters.length > 0 ? { parameters } : {}),
        ...(requestBody === undefined ? {} : { requestBody }),
        responses,
      };
      paths[path] ??= {};
      paths[path][RequestMethod[method].toLowerCase()] = operation;
    }
  }

  const sortedPaths = Object.fromEntries(
    Object.keys(paths)
      .sort()
      .map((path) => [path, paths[path]]),
  );
  return documentFor(sortedPaths);
}
