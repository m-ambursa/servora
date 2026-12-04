import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { ModulesContainer } from '@nestjs/core';
import {
  IS_PUBLIC,
  REQUIRED_PERMISSIONS,
  REQUIRE_STEP_UP,
  STAFF_ONLY,
} from '../../src/common/security/decorators.js';
import type { TestContext } from './test-app.js';

export interface RouteInfo {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Without the /api/v1 prefix, e.g. "admin/orders/:id". */
  path: string;
  controller: string;
  handler: string;
  isPublic: boolean;
  permissions: string[];
  stepUp: boolean;
  staffOnly: boolean;
}

const join = (...parts: string[]) =>
  parts
    .flatMap((p) => p.split('/'))
    .filter(Boolean)
    .join('/');

/** Every HTTP route the app serves, read from Nest's own metadata (as the router does). */
export function listRoutes(ctx: TestContext): RouteInfo[] {
  const out: RouteInfo[] = [];
  for (const mod of ctx.app.get(ModulesContainer).values()) {
    for (const wrapper of mod.controllers.values()) {
      const type = wrapper.metatype as (new (...args: never[]) => unknown) | null;
      if (!type) continue;
      const base =
        (Reflect.getMetadata(PATH_METADATA, type) as string | string[] | undefined) ?? '';
      const classPublic = Reflect.getMetadata(IS_PUBLIC, type) === true;
      const classPerms =
        (Reflect.getMetadata(REQUIRED_PERMISSIONS, type) as string[] | undefined) ?? [];
      const proto = type.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const fn = proto[name];
        if (name === 'constructor' || typeof fn !== 'function') continue;
        const sub = Reflect.getMetadata(PATH_METADATA, fn) as string | string[] | undefined;
        const verb = Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod | undefined;
        if (sub === undefined || verb === undefined) continue;
        for (const b of Array.isArray(base) ? base : [base]) {
          for (const s of Array.isArray(sub) ? sub : [sub]) {
            out.push({
              method: RequestMethod[verb] as RouteInfo['method'],
              path: join(b, s),
              controller: type.name,
              handler: name,
              isPublic: classPublic || Reflect.getMetadata(IS_PUBLIC, fn) === true,
              permissions: [
                ...classPerms,
                ...((Reflect.getMetadata(REQUIRED_PERMISSIONS, fn) as string[] | undefined) ?? []),
              ],
              stepUp: Reflect.getMetadata(REQUIRE_STEP_UP, fn) === true,
              staffOnly: Reflect.getMetadata(STAFF_ONLY, fn) === true,
            });
          }
        }
      }
    }
  }
  return out.sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));
}

/** A concrete URL for a route: path parameters become a random UUID that matches nothing. */
export function concrete(route: RouteInfo): string {
  return `/api/v1/${route.path.replace(/:[A-Za-z]+/g, '0190a8c2-7f3e-7000-8000-000000000000')}`;
}
