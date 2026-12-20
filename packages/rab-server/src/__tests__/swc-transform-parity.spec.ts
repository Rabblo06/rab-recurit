/**
 * The Jest transform (tools/jest-swc-transform.cjs, @swc/jest since 2026-12) keeps what NestJS and TypeORM read off the
 * compiled classes: legacy decorators and their reflected metadata. If it ever stops emitting `design:paramtypes`,
 * dependency injection by type fails; if `design:type` changes, TypeORM infers other column types. Both would surface
 * somewhere in the integration suites, but only as an unrelated-looking failure; this spec names the cause.
 * Known SWC difference from tsc, harmless here: SWC also records `design:type = Function` on the class itself for every
 * class with a constructor parameter. NestJS reads that key only for a bare `@Inject()` (no token) on a constructor
 * parameter, where it would then inject `Function`; this code base never writes a bare `@Inject()` (always a token or none),
 * and the last test below keeps it that way.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource, getMetadataArgsStorage } from 'typeorm';

import { coreDataSourceOptions } from '../database/typeorm/core/core.datasource';
import { AuthService } from '../engine/core-modules/auth/services/auth.service';
import { EnvironmentService } from '../engine/core-modules/environment/environment.service';
import { User } from '../engine/core-modules/identity/entities/user.entity';
import { PermissionsModule } from '../engine/core-modules/permissions/permissions.module';
import { PermissionsService } from '../engine/core-modules/permissions/permissions.service';
import { SecretEncryptionModule } from '../engine/core-modules/secret-encryption/secret-encryption.module';
import { SecretEncryptionService } from '../engine/core-modules/secret-encryption/secret-encryption.service';
import { SecretRotationService } from '../engine/core-modules/secret-encryption/secret-rotation.service';
import { TenantContextService } from '../engine/core-modules/tenant/tenant-context.service';

describe('the Jest transform keeps decorator metadata (NestJS DI, TypeORM column types)', () => {
  it('emits design:paramtypes for real injectables: one real class per constructor parameter, in order', () => {
    expect(Reflect.getMetadata('design:paramtypes', SecretRotationService)).toEqual([DataSource, TenantContextService, SecretEncryptionService]);
    expect(Reflect.getMetadata('design:paramtypes', SecretEncryptionService)).toEqual([EnvironmentService]);
    expect(Reflect.getMetadata('design:paramtypes', PermissionsService)).toEqual([TenantContextService]);
    const auth: unknown[] = Reflect.getMetadata('design:paramtypes', AuthService);
    expect(auth.length).toBeGreaterThan(10);
    for (const type of auth) {
      expect(typeof type).toBe('function');
      expect(type).not.toBe(Object);
    }
    // Property injection reads design:type when @Inject() names no token; here it names one, and the type is still emitted.
    expect(Reflect.getMetadata('design:type', PermissionsService.prototype, 'primaryDataSource')).toBe(DataSource);
  });

  it('compiles real modules: Nest resolves every constructor dependency by its reflected type', async () => {
    const tenantContext = { stub: 'tenant-context' };
    const dataSource = { stub: 'data-source' };
    @Global()
    @Module({
      providers: [
        { provide: EnvironmentService, useValue: { get: (key: string) => (key === 'APP_SECRET' ? 'x'.repeat(64) : undefined) } },
        { provide: TenantContextService, useValue: tenantContext },
        { provide: DataSource, useValue: dataSource },
      ],
      exports: [EnvironmentService, TenantContextService, DataSource],
    })
    class StubsModule {}

    const moduleRef = await Test.createTestingModule({ imports: [StubsModule, SecretEncryptionModule, PermissionsModule] }).compile();
    try {
      const rotation = moduleRef.get(SecretRotationService);
      const encryption = moduleRef.get(SecretEncryptionService);
      const permissions = moduleRef.get(PermissionsService);
      // Each parameter got the provider registered for its type, not merely "something".
      expect(rotation).toMatchObject({ dataSource, tenantContext, secretEncryption: encryption });
      expect(permissions).toMatchObject({ tenantContext, primaryDataSource: dataSource });
      // And the service really works with what it was given: an encrypt/decrypt round trip.
      expect(encryption.decrypt(encryption.encrypt('parity'))).toBe('parity');
    } finally {
      await moduleRef.close();
    }
  });

  it('keeps TypeORM column types: alias-typed columns reflect Object and carry their explicit type, every core entity validates', async () => {
    // CLAUDE.md "Resolved gotchas": a property typed with a @rab/shared string-union alias reflects as Object, so it needs
    // an explicit `type: 'text'`. The transform must reflect exactly that, as tsc and ts-jest did.
    expect(Reflect.getMetadata('design:type', User.prototype, 'status')).toBe(Object);
    expect(Reflect.getMetadata('design:type', User.prototype, 'firstName')).toBe(String);
    expect(Reflect.getMetadata('design:type', User.prototype, 'lastLoginAt')).toBe(Date);
    const status = getMetadataArgsStorage().columns.find((c) => c.target === User && c.propertyName === 'status');
    expect(status?.options.type).toBe('text');

    // TypeORM's own metadata build and validation (DataTypeNotSupportedError for a reflected Object without an explicit
    // type, among others) over every entity the API registers. No connection is opened.
    const ds = new DataSource({ type: 'postgres', entities: coreDataSourceOptions.entities });
    await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
    expect(ds.entityMetadatas.length).toBeGreaterThan(50);
    const userStatus = ds.getMetadata(User).findColumnWithPropertyName('status');
    expect(userStatus?.type).toBe('text');
    expect(ds.getMetadata(User).findColumnWithPropertyName('lastLoginAt')?.type).toBe('timestamptz');
  });

  it('no constructor parameter uses a bare @Inject() (SWC would hand Nest the class-level design:type, Function)', () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts') && p !== __filename && /@Inject\(\s*\)/.test(readFileSync(p, 'utf8'))) offenders.push(p);
      }
    };
    walk(join(__dirname, '..'));
    walk(join(__dirname, '..', '..', '..', 'rab-worker', 'src'));
    expect(offenders).toEqual([]);
  });
});
