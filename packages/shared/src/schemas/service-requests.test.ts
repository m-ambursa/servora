import { describe, expect, it } from 'vitest';
import {
  DISCLAIMER_VERSION,
  SERVICE_REQUEST_FORMS,
  SERVICE_REQUEST_SLUGS,
  SERVICE_REQUEST_TYPES,
  SERVICE_REQUEST_TYPE_INFO,
  ageOn,
  affidavitDetails,
  cacBusinessNameDetails,
  cacLimitedCompanyDetails,
  dateSchema,
  ninSchema,
  serviceRequestTypeForSlug,
  uploadIntentSchema,
} from './service-requests.js';

const address = { line: '12 Allen Avenue', city: 'Ikeja', state: 'Lagos' };
const person = {
  fullName: 'Ada Obi',
  dateOfBirth: '1990-05-17',
  phone: '08031234567',
  email: 'ada@example.com',
  address,
  occupation: 'Trader',
};

describe('building blocks', () => {
  it('NIN is exactly 11 digits', () => {
    expect(ninSchema.safeParse('12345678901').success).toBe(true);
    expect(ninSchema.safeParse(' 12345678901 ').success).toBe(true);
    expect(ninSchema.safeParse('1234567890').success).toBe(false);
    expect(ninSchema.safeParse('1234567890a').success).toBe(false);
  });

  it('dates must be real and not in the future', () => {
    expect(dateSchema.safeParse('2000-02-29').success).toBe(true);
    expect(dateSchema.safeParse('2001-02-30').success).toBe(false);
    expect(dateSchema.safeParse('17/05/1990').success).toBe(false);
    expect(dateSchema.safeParse('2999-01-01').success).toBe(false);
  });

  it('computes age on a given day, counting the birthday itself', () => {
    const on = new Date('2026-05-17T12:00:00Z');
    expect(ageOn('2008-05-17', on)).toBe(18);
    expect(ageOn('2008-05-18', on)).toBe(17);
  });
});

describe('CAC forms', () => {
  const bn = {
    proposedNames: ['Ada Phones', 'Ada Gadgets'],
    natureOfBusiness: 'Retail of phones and accessories',
    businessAddress: address,
    proprietor: person,
  };

  it('accepts a complete business-name application', () => {
    expect(cacBusinessNameDetails.safeParse(bn).success).toBe(true);
  });

  it('needs two different proposed names and an adult proprietor', () => {
    expect(
      cacBusinessNameDetails.safeParse({ ...bn, proposedNames: ['Ada Phones', 'ada phones'] })
        .success,
    ).toBe(false);
    expect(cacBusinessNameDetails.safeParse({ ...bn, proposedNames: ['Ada Phones'] }).success).toBe(
      false,
    );
    const minor = { ...person, dateOfBirth: `${new Date().getUTCFullYear() - 10}-01-01` };
    expect(cacBusinessNameDetails.safeParse({ ...bn, proprietor: minor }).success).toBe(false);
  });

  it('rejects unknown fields (strict objects)', () => {
    expect(cacBusinessNameDetails.safeParse({ ...bn, nin: '12345678901' }).success).toBe(false);
  });

  it('limited company: minimum share capital and allotment within capital', () => {
    const ltd = {
      proposedNames: ['Ada Holdings', 'Ada Group'],
      natureOfBusiness: 'General merchandise and logistics',
      registeredAddress: address,
      shareCapitalNaira: 1_000_000,
      directors: [{ ...person, shares: 600_000, isShareholder: true }],
    };
    expect(cacLimitedCompanyDetails.safeParse(ltd).success).toBe(true);
    expect(cacLimitedCompanyDetails.safeParse({ ...ltd, shareCapitalNaira: 99_999 }).success).toBe(
      false,
    );
    const over = cacLimitedCompanyDetails.safeParse({
      ...ltd,
      directors: [{ ...person, shares: 1_000_001, isShareholder: true }],
    });
    expect(over.success).toBe(false);
    expect(over.error?.issues[0]?.path).toEqual(['directors']);
    const none = cacLimitedCompanyDetails.safeParse({
      ...ltd,
      directors: [{ ...person, shares: 0, isShareholder: false }],
    });
    expect(none.success).toBe(false);
  });
});

describe('affidavits', () => {
  const deponent = {
    fullName: 'Ada Obi',
    gender: 'FEMALE',
    occupation: 'Trader',
    address,
    swearing: 'AFFIRMATION',
  };

  it('validates the fields for the chosen affidavit type', () => {
    expect(
      affidavitDetails.safeParse({
        affidavitType: 'CHANGE_OF_NAME',
        deponent,
        formerName: 'Ada Eze',
        newName: 'Ada Obi',
        reason: 'Marriage',
      }).success,
    ).toBe(true);
    // Fields of another type are not accepted.
    expect(
      affidavitDetails.safeParse({
        affidavitType: 'GENERAL',
        deponent,
        formerName: 'Ada Eze',
        facts: 'I am the owner of the shop at 12 Allen Avenue.',
      }).success,
    ).toBe(false);
  });
});

describe('uploads', () => {
  const ok = { category: 'ID_CARD', filename: 'id.png', mimeType: 'image/png', sizeBytes: 2048 };

  it('accepts PDF/JPG/PNG up to 5 MB', () => {
    expect(uploadIntentSchema.safeParse(ok).success).toBe(true);
    expect(uploadIntentSchema.safeParse({ ...ok, sizeBytes: 5 * 1024 * 1024 }).success).toBe(true);
  });

  it('rejects other types, oversize, tiny files and path-like names', () => {
    expect(uploadIntentSchema.safeParse({ ...ok, mimeType: 'image/gif' }).success).toBe(false);
    expect(uploadIntentSchema.safeParse({ ...ok, sizeBytes: 5 * 1024 * 1024 + 1 }).success).toBe(
      false,
    );
    expect(uploadIntentSchema.safeParse({ ...ok, sizeBytes: 10 }).success).toBe(false);
    expect(uploadIntentSchema.safeParse({ ...ok, filename: '../etc/passwd' }).success).toBe(false);
  });
});

describe('type catalogue', () => {
  it('every type has a form, an intermediary notice and a slug that round-trips', () => {
    for (const type of SERVICE_REQUEST_TYPES) {
      expect(SERVICE_REQUEST_FORMS[type]).toBeDefined();
      expect(SERVICE_REQUEST_TYPE_INFO[type].disclaimer).toMatch(/not a government agency/);
      expect(serviceRequestTypeForSlug(SERVICE_REQUEST_SLUGS[type])).toBe(type);
    }
    expect(serviceRequestTypeForSlug('unknown')).toBeNull();
    expect(DISCLAIMER_VERSION).toMatch(/^\d{4}-\d{2}-[a-z]$/);
  });

  it('NIN work is only ever done by NIMC-licensed partners', () => {
    expect(SERVICE_REQUEST_TYPE_INFO.NIN_ENROLMENT.partnerType).toBe('NIMC_PARTNER');
    expect(SERVICE_REQUEST_TYPE_INFO.NIN_MODIFICATION.partnerType).toBe('NIMC_PARTNER');
    // The NIN itself is a protected (encrypted) field, never part of the plain details.
    expect(SERVICE_REQUEST_FORMS.NIN_MODIFICATION.sensitive.safeParse({}).success).toBe(false);
    expect(
      SERVICE_REQUEST_FORMS.NIN_MODIFICATION.details.safeParse({
        fullName: 'Ada Obi',
        field: 'NAME',
        reason: 'Spelling error on my record',
        contactPhone: '08031234567',
        nin: '12345678901',
      }).success,
    ).toBe(false);
  });
});
