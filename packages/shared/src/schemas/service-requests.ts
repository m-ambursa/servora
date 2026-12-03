import { z } from 'zod';
import { nigerianPhoneSchema, emailSchema } from './auth.js';

/**
 * Assisted services (CAC, NIN, affidavits): form definitions shared by the API (validation) and
 * the web app (forms). Each request type has a non-sensitive `details` object (stored as JSON)
 * and a `sensitive` object (NIN and similar; AES-256-GCM encrypted at rest, never shown in lists,
 * notifications or WhatsApp messages).
 */

export const SERVICE_REQUEST_TYPES = [
  'CAC_BUSINESS_NAME',
  'CAC_LIMITED_COMPANY',
  'NIN_ENROLMENT',
  'NIN_MODIFICATION',
  'AFFIDAVIT',
] as const;
export type ServiceRequestType = (typeof SERVICE_REQUEST_TYPES)[number];

export const SERVICE_REQUEST_STATUSES = [
  'DRAFT',
  'SUBMITTED',
  'UNDER_REVIEW',
  'AWAITING_CUSTOMER_INFO',
  'ASSIGNED',
  'IN_PROGRESS',
  'SUBMITTED_TO_AUTHORITY',
  'COMPLETED',
  'REJECTED',
  'CANCELLED',
] as const;
export type ServiceRequestStatus = (typeof SERVICE_REQUEST_STATUSES)[number];

export const DOCUMENT_CATEGORIES = [
  'ID_CARD',
  'PASSPORT_PHOTO',
  'SIGNATURE',
  'PROOF_OF_ADDRESS',
  'CERTIFICATE',
  'AFFIDAVIT_FINAL',
  'RECEIPT',
  'OTHER',
] as const;
export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];

/** Accepted upload types. The server also checks the file's leading bytes, not just the name. */
export const UPLOAD_MIME_TYPES = ['application/pdf', 'image/jpeg', 'image/png'] as const;
export type UploadMimeType = (typeof UPLOAD_MIME_TYPES)[number];
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
export const MIN_UPLOAD_BYTES = 100;

export const NIGERIAN_STATES = [
  'Abia',
  'Adamawa',
  'Akwa Ibom',
  'Anambra',
  'Bauchi',
  'Bayelsa',
  'Benue',
  'Borno',
  'Cross River',
  'Delta',
  'Ebonyi',
  'Edo',
  'Ekiti',
  'Enugu',
  'FCT',
  'Gombe',
  'Imo',
  'Jigawa',
  'Kaduna',
  'Kano',
  'Katsina',
  'Kebbi',
  'Kogi',
  'Kwara',
  'Lagos',
  'Nasarawa',
  'Niger',
  'Ogun',
  'Ondo',
  'Osun',
  'Oyo',
  'Plateau',
  'Rivers',
  'Sokoto',
  'Taraba',
  'Yobe',
  'Zamfara',
] as const;

// ── Building blocks ──

const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const personName = text(2, 120).regex(/^[\p{L}][\p{L} .'-]*$/u, 'Use letters only');

export const ninSchema = z
  .string()
  .trim()
  .regex(/^\d{11}$/, 'NIN must be 11 digits');

/** Whole years between a YYYY-MM-DD birth date and `on`. */
export function ageOn(dateOfBirth: string, on: Date = new Date()): number {
  const [y, m, d] = dateOfBirth.split('-').map(Number) as [number, number, number];
  let age = on.getUTCFullYear() - y;
  const beforeBirthday =
    on.getUTCMonth() + 1 < m || (on.getUTCMonth() + 1 === m && on.getUTCDate() < d);
  if (beforeBirthday) age -= 1;
  return age;
}

export const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD')
  // Round-trip check: Date quietly rolls 2001-02-30 over to 2 March.
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Enter a real date')
  .refine(
    (v) => new Date(`${v}T00:00:00Z`).getTime() <= Date.now(),
    'Date cannot be in the future',
  );

const adultDateOfBirth = dateSchema.refine((v) => ageOn(v) >= 18, 'Must be at least 18 years old');

export const addressSchema = z.strictObject({
  line: text(5, 200),
  city: text(2, 80),
  state: z.enum(NIGERIAN_STATES),
});

const proposedNames = z
  .array(text(3, 100))
  .length(2, 'Give two proposed names in order of preference')
  .refine(
    (names) =>
      names.length !== 2 || names[0]!.trim().toLowerCase() !== names[1]!.trim().toLowerCase(),
    'The two names must be different',
  );

const person = z.strictObject({
  fullName: personName,
  dateOfBirth: adultDateOfBirth,
  phone: nigerianPhoneSchema,
  email: emailSchema,
  address: addressSchema,
  occupation: text(2, 80),
});

// ── CAC business name ──

export const cacBusinessNameDetails = z.strictObject({
  proposedNames,
  natureOfBusiness: text(10, 300),
  businessAddress: addressSchema,
  commencementDate: dateSchema.optional(),
  proprietor: person,
});
export const cacBusinessNameSensitive = z.strictObject({ proprietorNin: ninSchema });

// ── CAC private limited company ──

/** Minimum issued share capital for a private company under CAMA 2020: ₦100,000. */
export const MIN_SHARE_CAPITAL_NAIRA = 100_000;

export const cacLimitedCompanyDetails = z
  .strictObject({
    proposedNames,
    natureOfBusiness: text(10, 300),
    registeredAddress: addressSchema,
    shareCapitalNaira: z.number().int().min(MIN_SHARE_CAPITAL_NAIRA).max(1_000_000_000_000),
    directors: z
      .array(person.extend({ shares: z.number().int().min(0), isShareholder: z.boolean() }))
      .min(1)
      .max(5),
  })
  .superRefine((v, ctx) => {
    const allotted = v.directors.reduce((sum, d) => sum + (d.isShareholder ? d.shares : 0), 0);
    if (allotted < 1)
      ctx.addIssue({ code: 'custom', path: ['directors'], message: 'Allot shares to someone' });
    if (allotted > v.shareCapitalNaira)
      ctx.addIssue({
        code: 'custom',
        path: ['directors'],
        message: 'Shares allotted exceed the share capital (₦1 per share)',
      });
  });
export const cacLimitedCompanySensitive = z.strictObject({
  /** One NIN per director, in the same order. */
  directorNins: z.array(ninSchema).min(1).max(5),
});

// ── NIN ──

export const ninEnrolmentDetails = z.strictObject({
  fullName: personName,
  gender: z.enum(['MALE', 'FEMALE']),
  stateOfOrigin: z.enum(NIGERIAN_STATES),
  residentialAddress: addressSchema,
  preferredCentreState: z.enum(NIGERIAN_STATES),
  contactPhone: nigerianPhoneSchema,
});
export const ninEnrolmentSensitive = z.strictObject({ dateOfBirth: dateSchema });

export const NIN_MODIFICATION_FIELDS = ['NAME', 'DATE_OF_BIRTH', 'ADDRESS', 'PHONE'] as const;

export const ninModificationDetails = z.strictObject({
  fullName: personName,
  field: z.enum(NIN_MODIFICATION_FIELDS),
  reason: text(10, 500),
  contactPhone: nigerianPhoneSchema,
});
export const ninModificationSensitive = z.strictObject({
  nin: ninSchema,
  currentValue: text(1, 200),
  requestedValue: text(1, 200),
});

// ── Affidavits ──

export const AFFIDAVIT_TYPES = [
  'CHANGE_OF_NAME',
  'LOSS_OF_DOCUMENT',
  'AGE_DECLARATION',
  'GENERAL',
] as const;
export type AffidavitType = (typeof AFFIDAVIT_TYPES)[number];

const deponent = z.strictObject({
  fullName: personName,
  gender: z.enum(['MALE', 'FEMALE']),
  occupation: text(2, 80),
  address: addressSchema,
  /** Christians and Muslims swear an oath; others affirm (Oaths Act). */
  swearing: z.enum(['OATH_CHRISTIAN', 'OATH_MUSLIM', 'AFFIRMATION']),
});

export const affidavitDetails = z.discriminatedUnion('affidavitType', [
  z.strictObject({
    affidavitType: z.literal('CHANGE_OF_NAME'),
    deponent,
    formerName: personName,
    newName: personName,
    reason: text(5, 300),
  }),
  z.strictObject({
    affidavitType: z.literal('LOSS_OF_DOCUMENT'),
    deponent,
    documentDescription: text(5, 200),
    lossDate: dateSchema,
    circumstances: text(20, 1500),
  }),
  z.strictObject({
    affidavitType: z.literal('AGE_DECLARATION'),
    deponent,
    subjectName: personName,
    dateOfBirth: dateSchema,
    placeOfBirth: text(2, 120),
    relationship: text(2, 60),
  }),
  z.strictObject({
    affidavitType: z.literal('GENERAL'),
    deponent,
    facts: text(20, 4000),
  }),
]);
export const affidavitSensitive = z.strictObject({});

export const SERVICE_REQUEST_FORMS = {
  CAC_BUSINESS_NAME: { details: cacBusinessNameDetails, sensitive: cacBusinessNameSensitive },
  CAC_LIMITED_COMPANY: { details: cacLimitedCompanyDetails, sensitive: cacLimitedCompanySensitive },
  NIN_ENROLMENT: { details: ninEnrolmentDetails, sensitive: ninEnrolmentSensitive },
  NIN_MODIFICATION: { details: ninModificationDetails, sensitive: ninModificationSensitive },
  AFFIDAVIT: { details: affidavitDetails, sensitive: affidavitSensitive },
} as const satisfies Record<ServiceRequestType, { details: z.ZodType; sensitive: z.ZodType }>;

export interface DocumentRequirement {
  category: DocumentCategory;
  label: string;
  hint: string;
  /** Minimum number of files the customer must upload before submitting. */
  min: number;
}

export interface ServiceRequestTypeInfo {
  type: ServiceRequestType;
  serviceCode: string;
  title: string;
  summary: string;
  /** Who does the regulated work. Shown to customers; we are an intermediary. */
  authority: string;
  partnerType: 'CAC_AGENT' | 'NIMC_PARTNER' | 'LEGAL_PRACTITIONER';
  documents: DocumentRequirement[];
  disclaimer: string;
  /** Rough guide only; set by the authority. */
  typicalDuration: string;
}

const ID_DOC: DocumentRequirement = {
  category: 'ID_CARD',
  label: 'Valid ID',
  hint: 'NIN slip, national ID card, international passport, driver’s licence or voter’s card.',
  min: 1,
};
const PHOTO_DOC: DocumentRequirement = {
  category: 'PASSPORT_PHOTO',
  label: 'Passport photograph',
  hint: 'Recent, plain white background.',
  min: 1,
};
const SIGNATURE_DOC: DocumentRequirement = {
  category: 'SIGNATURE',
  label: 'Signature',
  hint: 'Sign on plain white paper and take a clear photo or scan.',
  min: 1,
};

export const DISCLAIMER_VERSION = '2026-12-a';

const INTERMEDIARY =
  'Servora is an independent service provider, not a government agency, court or regulator. ';

export const SERVICE_REQUEST_TYPE_INFO: Record<ServiceRequestType, ServiceRequestTypeInfo> = {
  CAC_BUSINESS_NAME: {
    type: 'CAC_BUSINESS_NAME',
    serviceCode: 'CAC_BUSINESS_NAME',
    title: 'Business name registration',
    summary: 'Register a business name with the Corporate Affairs Commission.',
    authority: 'Corporate Affairs Commission (CAC)',
    partnerType: 'CAC_AGENT',
    documents: [ID_DOC, PHOTO_DOC, SIGNATURE_DOC],
    disclaimer:
      INTERMEDIARY +
      'An accredited CAC agent files your application on the CAC portal. Name approval and ' +
      'registration are decided by CAC; we cannot guarantee a name will be approved. Our fee ' +
      'includes the CAC filing fee shown at checkout.',
    typicalDuration: '3–10 working days after name approval',
  },
  CAC_LIMITED_COMPANY: {
    type: 'CAC_LIMITED_COMPANY',
    serviceCode: 'CAC_LIMITED_COMPANY',
    title: 'Private limited company (LTD) registration',
    summary: 'Incorporate a private company limited by shares with CAC.',
    authority: 'Corporate Affairs Commission (CAC)',
    partnerType: 'CAC_AGENT',
    documents: [
      { ...ID_DOC, hint: `${ID_DOC.hint} One for each director.` },
      { ...PHOTO_DOC, hint: 'One for each director.' },
      { ...SIGNATURE_DOC, hint: 'One for each director.' },
    ],
    disclaimer:
      INTERMEDIARY +
      'An accredited CAC agent files your incorporation on the CAC portal. Name approval and ' +
      'incorporation are decided by CAC. Stamp duty depends on the share capital and is shown ' +
      'at checkout.',
    typicalDuration: '5–15 working days after name approval',
  },
  NIN_ENROLMENT: {
    type: 'NIN_ENROLMENT',
    serviceCode: 'NIN_ASSISTANCE',
    title: 'NIN enrolment assistance',
    summary: 'We book and prepare your enrolment with a NIMC-licensed front-end partner.',
    authority: 'National Identity Management Commission (NIMC)',
    partnerType: 'NIMC_PARTNER',
    documents: [
      {
        category: 'OTHER',
        label: 'Birth certificate or declaration of age',
        hint: 'Or another document that shows your date of birth.',
        min: 1,
      },
      { ...PHOTO_DOC, min: 0 },
    ],
    disclaimer:
      INTERMEDIARY +
      'Enrolment is done only by NIMC or a NIMC-licensed front-end partner. You must attend ' +
      'in person for fingerprints and a photo. We never issue, print or change NINs ourselves.',
    typicalDuration: 'Appointment within 5 working days; NIN issued by NIMC',
  },
  NIN_MODIFICATION: {
    type: 'NIN_MODIFICATION',
    serviceCode: 'NIN_ASSISTANCE',
    title: 'NIN data modification assistance',
    summary: 'Correct your name, date of birth, address or phone number on your NIN record.',
    authority: 'National Identity Management Commission (NIMC)',
    partnerType: 'NIMC_PARTNER',
    documents: [
      ID_DOC,
      {
        category: 'OTHER',
        label: 'Supporting document',
        hint: 'For example a marriage certificate, sworn affidavit or birth certificate.',
        min: 1,
      },
    ],
    disclaimer:
      INTERMEDIARY +
      'Modifications are made only by NIMC through a NIMC-licensed partner, and NIMC decides ' +
      'whether to approve them. Date-of-birth changes are limited by NIMC policy and may need ' +
      'more evidence.',
    typicalDuration: '5–20 working days, set by NIMC',
  },
  AFFIDAVIT: {
    type: 'AFFIDAVIT',
    serviceCode: 'AFFIDAVIT',
    title: 'Sworn affidavit',
    summary: 'We draft your affidavit and a commissioner for oaths administers it.',
    authority: 'Commissioner for oaths (court registry or notary)',
    partnerType: 'LEGAL_PRACTITIONER',
    documents: [ID_DOC],
    disclaimer:
      INTERMEDIARY +
      'We are not a law firm and this is not legal advice. A licensed legal practitioner reviews ' +
      'the draft, and the affidavit is sworn before a commissioner for oaths. Making a false ' +
      'statement in an affidavit is a criminal offence.',
    typicalDuration: '1–3 working days',
  },
};

export function documentRequirements(type: ServiceRequestType): DocumentRequirement[] {
  return SERVICE_REQUEST_TYPE_INFO[type].documents;
}

// ── API bodies ──

export const createServiceRequestSchema = z.strictObject({
  type: z.enum(SERVICE_REQUEST_TYPES),
  productId: z.uuid(),
  details: z.record(z.string(), z.unknown()),
  sensitive: z.record(z.string(), z.unknown()).default({}),
});

export const updateServiceRequestSchema = z.strictObject({
  productId: z.uuid().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  sensitive: z.record(z.string(), z.unknown()).optional(),
});

export const submitServiceRequestSchema = z.strictObject({
  acceptDisclaimer: z.literal(true, { error: 'Please confirm you have read the notice' }),
  disclaimerVersion: z.string().min(1).max(32),
});

export const uploadIntentSchema = z.strictObject({
  category: z.enum(DOCUMENT_CATEGORIES),
  filename: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^/\\\0]+$/, 'Invalid file name'),
  mimeType: z.enum(UPLOAD_MIME_TYPES, { error: 'Upload a PDF, JPG or PNG file' }),
  sizeBytes: z
    .number()
    .int()
    .min(MIN_UPLOAD_BYTES, 'This file is empty or too small')
    .max(MAX_UPLOAD_BYTES, 'Files must be 5 MB or smaller'),
});

/** URL slugs for the request forms (web: /requests/new/<slug>). */
export const SERVICE_REQUEST_SLUGS: Record<ServiceRequestType, string> = {
  CAC_BUSINESS_NAME: 'cac-business-name',
  CAC_LIMITED_COMPANY: 'cac-limited-company',
  NIN_ENROLMENT: 'nin-enrolment',
  NIN_MODIFICATION: 'nin-modification',
  AFFIDAVIT: 'affidavit',
};

export function serviceRequestTypeForSlug(slug: string): ServiceRequestType | null {
  const hit = Object.entries(SERVICE_REQUEST_SLUGS).find(([, s]) => s === slug);
  return hit ? (hit[0] as ServiceRequestType) : null;
}
