import { randomUUID } from 'node:crypto';

import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { FilePreviewsDto } from '../core-modules/storage/dto/file-previews.dto';
import { PostAiMessageDto } from '../../modules/ai/dto/post-ai-message.dto';
import { CreateShiftAndSendDto } from '../../modules/offer/dto/create-shift-and-send.dto';
import { SendBulkOfferDto } from '../../modules/offer/dto/send-bulk-offer.dto';
import { ShiftRecipientsDto } from '../../modules/offer/dto/send-offers-to-shifts.dto';
import { SetRequestedStaffDto } from '../../modules/scheduling/dto/set-requested-staff.dto';
import { RequestedStaffTimeDto, SubmitShiftRequestDto } from '../../modules/scheduling/dto/submit-shift-request.dto';
import { BulkEmailDto } from '../../modules/staff/dto/bulk-email.dto';
import { newRowId } from './new-row-id';

/**
 * Phase D-4 (SQL-REVIEW-DB-PRS.md §103): the app-side row-id helper makes RFC 9562 version-7 ids, and the ten validators
 * that used to be `@IsUUID('4')` (the §103 blocker list) now accept v4 AND v7 while still refusing anything that is not a
 * UUID. The version nibble was never a security property; the shape check stays.
 */
const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('newRowId (D-4 app-made row ids)', () => {
  it('returns version 7, variant 10xx, lower-case canonical UUIDs', () => {
    for (let i = 0; i < 2000; i++) expect(newRowId()).toMatch(V7);
  });

  it('10,000 ids are unique and sort in creation order across milliseconds', async () => {
    const ids = Array.from({ length: 10_000 }, () => newRowId());
    expect(new Set(ids).size).toBe(ids.length);
    const before = newRowId();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const after = newRowId();
    expect(before < after).toBe(true);
  });

  it('exports nothing that decodes a time from an id (created_at is the only time source)', async () => {
    const mod = await import('./new-row-id');
    expect(Object.keys(mod)).toEqual(['newRowId']);
  });
});

const JUNK = ['not-a-uuid', '', '123', '01a2cf47-bc70-72cc-ad19-1d3b657496a', '01a2cf47bc7072ccad191d3b657496ab0', "' OR 1=1 --", '01a2cf47-bc70-72cc-ad19-1d3b657496ag'];

/** The ten former `@IsUUID('4')` sites: (dto, property, is an array). */
const SITES: Array<[string, new () => object, string, boolean]> = [
  ['file-previews.dto.ts:8', FilePreviewsDto, 'fileIds', true],
  ['post-ai-message.dto.ts:18', PostAiMessageDto, 'clientRequestId', false],
  ['create-shift-and-send.dto.ts:61', CreateShiftAndSendDto, 'staffProfileIds', true],
  ['send-bulk-offer.dto.ts:25', SendBulkOfferDto, 'staffProfileIds', true],
  ['send-offers-to-shifts.dto.ts:18', ShiftRecipientsDto, 'staffProfileIds', true],
  ['set-requested-staff.dto.ts:8', SetRequestedStaffDto, 'staffProfileIds', true],
  ['set-requested-staff.dto.ts:14', SetRequestedStaffDto, 'expectedStaffProfileIds', true],
  ['submit-shift-request.dto.ts:6', RequestedStaffTimeDto, 'staffProfileId', false],
  ['submit-shift-request.dto.ts:66', SubmitShiftRequestDto, 'staffProfileIds', true],
  ['bulk-email.dto.ts:18', BulkEmailDto, 'userIds', true],
];

async function uuidErrorsFor(dto: new () => object, property: string, isArray: boolean, value: string): Promise<string[]> {
  const instance = plainToInstance(dto, { [property]: isArray ? [value] : value });
  const errors = await validate(instance);
  return errors.filter((e) => e.property === property).flatMap((e) => Object.keys(e.constraints ?? {})).filter((c) => c === 'isUuid');
}

describe('the ten former v4-only validators (D-4 blocker 2)', () => {
  it('lists exactly ten sites', () => expect(SITES).toHaveLength(10));

  it.each(SITES)('%s accepts a v4 and a v7 id', async (_site, dto, property, isArray) => {
    expect(await uuidErrorsFor(dto, property, isArray, randomUUID())).toEqual([]);
    expect(await uuidErrorsFor(dto, property, isArray, newRowId())).toEqual([]);
  });

  it.each(SITES)('%s still refuses anything that is not a UUID', async (_site, dto, property, isArray) => {
    for (const junk of JUNK) expect(await uuidErrorsFor(dto, property, isArray, junk)).toEqual(['isUuid']);
  });
});
