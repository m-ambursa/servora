'use client';

import { Plus, Trash2 } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import {
  type FieldErrors,
  type FieldValues,
  type Resolver,
  type UseFormReturn,
  useFieldArray,
  useWatch,
} from 'react-hook-form';
import {
  MIN_SHARE_CAPITAL_NAIRA,
  NIGERIAN_STATES,
  NIN_MODIFICATION_FIELDS,
  SERVICE_REQUEST_FORMS,
  type ServiceRequestType,
} from '@servora/shared';
import { Button, Field, Input, Select, Textarea, cn } from '@servora/ui';
import type { z } from 'zod';

/**
 * Form values mirror the API body ({ productId, details, sensitive }), except that limited-company
 * directors carry their NIN inline; `toPayload` moves those NINs into `sensitive.directorNins`.
 */
export type RequestFormValues = {
  productId: string;
  details: Record<string, unknown>;
  sensitive: Record<string, unknown>;
};

type Kind = 'text' | 'textarea' | 'date' | 'tel' | 'email' | 'number' | 'nin' | 'select';

interface FieldDef {
  name: string;
  label: string;
  kind?: Kind;
  hint?: string;
  options?: ReadonlyArray<readonly [string, string]>;
  autoComplete?: string;
  optional?: boolean;
  wide?: boolean;
}

interface Section {
  title: string;
  description?: string;
  fields: FieldDef[];
  /** Protected details: encrypted, only shown to the licensed partner handling the request. */
  sensitive?: boolean;
}

const STATES = NIGERIAN_STATES.map((s) => [s, s] as const);
const GENDERS = [
  ['MALE', 'Male'],
  ['FEMALE', 'Female'],
] as const;
const NIN_HINT = '11 digits. Stored encrypted and shown only to the licensed partner.';

function address(prefix: string, label = 'Address'): FieldDef[] {
  return [
    {
      name: `${prefix}.line`,
      label: `${label}: street`,
      autoComplete: 'street-address',
      wide: true,
    },
    { name: `${prefix}.city`, label: 'City or town', autoComplete: 'address-level2' },
    { name: `${prefix}.state`, label: 'State', kind: 'select', options: STATES },
  ];
}

function person(prefix: string): FieldDef[] {
  return [
    {
      name: `${prefix}.fullName`,
      label: 'Full name (as on your ID)',
      autoComplete: 'name',
      wide: true,
    },
    { name: `${prefix}.dateOfBirth`, label: 'Date of birth', kind: 'date', autoComplete: 'bday' },
    { name: `${prefix}.occupation`, label: 'Occupation' },
    { name: `${prefix}.phone`, label: 'Phone number', kind: 'tel', autoComplete: 'tel' },
    { name: `${prefix}.email`, label: 'Email address', kind: 'email', autoComplete: 'email' },
    ...address(`${prefix}.address`, 'Home address'),
  ];
}

const proposedNames: FieldDef[] = [
  { name: 'details.proposedNames.0', label: 'Proposed name (first choice)', wide: true },
  { name: 'details.proposedNames.1', label: 'Proposed name (second choice)', wide: true },
  {
    name: 'details.natureOfBusiness',
    label: 'What the business does',
    kind: 'textarea',
    hint: 'For example: retail of phones and accessories.',
    wide: true,
  },
];

const deponent: FieldDef[] = [
  { name: 'details.deponent.fullName', label: 'Your full name', autoComplete: 'name', wide: true },
  { name: 'details.deponent.gender', label: 'Gender', kind: 'select', options: GENDERS },
  { name: 'details.deponent.occupation', label: 'Occupation' },
  ...address('details.deponent.address', 'Your address'),
  {
    name: 'details.deponent.swearing',
    label: 'Oath or affirmation',
    kind: 'select',
    hint: 'Christians and Muslims usually swear an oath; anyone may affirm instead.',
    options: [
      ['OATH_CHRISTIAN', 'Oath (Christian)'],
      ['OATH_MUSLIM', 'Oath (Muslim)'],
      ['AFFIRMATION', 'Affirmation'],
    ],
  },
];

const AFFIDAVIT_FIELDS: Record<string, FieldDef[]> = {
  CHANGE_OF_NAME: [
    { name: 'details.formerName', label: 'Former name', wide: true },
    { name: 'details.newName', label: 'New name', wide: true },
    {
      name: 'details.reason',
      label: 'Reason for the change',
      kind: 'textarea',
      hint: 'For example: marriage.',
      wide: true,
    },
  ],
  LOSS_OF_DOCUMENT: [
    {
      name: 'details.documentDescription',
      label: 'Document that was lost',
      hint: 'For example: First Bank ATM card ending 1234.',
      wide: true,
    },
    { name: 'details.lossDate', label: 'Date it was lost (or noticed)', kind: 'date' },
    { name: 'details.circumstances', label: 'How it was lost', kind: 'textarea', wide: true },
  ],
  AGE_DECLARATION: [
    { name: 'details.subjectName', label: 'Name of the person whose age is declared', wide: true },
    { name: 'details.dateOfBirth', label: 'Their date of birth', kind: 'date' },
    { name: 'details.placeOfBirth', label: 'Place of birth' },
    {
      name: 'details.relationship',
      label: 'Your relationship to them',
      hint: 'For example: self, mother, uncle.',
    },
  ],
  GENERAL: [
    {
      name: 'details.facts',
      label: 'The facts you want to swear to',
      kind: 'textarea',
      hint: 'Write each fact plainly. A lawyer reviews the wording before it is sworn.',
      wide: true,
    },
  ],
};

function sectionsFor(type: ServiceRequestType, affidavitType: string | undefined): Section[] {
  switch (type) {
    case 'CAC_BUSINESS_NAME':
      return [
        {
          title: 'Business',
          fields: [
            ...proposedNames,
            ...address('details.businessAddress', 'Business address'),
            {
              name: 'details.commencementDate',
              label: 'Date the business started',
              kind: 'date',
              optional: true,
            },
          ],
        },
        { title: 'Proprietor', fields: person('details.proprietor') },
        {
          title: 'Protected details',
          sensitive: true,
          fields: [
            {
              name: 'sensitive.proprietorNin',
              label: 'Proprietor’s NIN',
              kind: 'nin',
              hint: NIN_HINT,
            },
          ],
        },
      ];
    case 'CAC_LIMITED_COMPANY':
      return [
        {
          title: 'Company',
          fields: [
            ...proposedNames,
            ...address('details.registeredAddress', 'Registered office'),
            {
              name: 'details.shareCapitalNaira',
              label: 'Share capital (₦)',
              kind: 'number',
              hint: `At least ₦${MIN_SHARE_CAPITAL_NAIRA.toLocaleString('en-NG')}. Shares are ₦1 each.`,
            },
          ],
        },
      ];
    case 'NIN_ENROLMENT':
      return [
        {
          title: 'Your details',
          fields: [
            { name: 'details.fullName', label: 'Full name', autoComplete: 'name', wide: true },
            { name: 'details.gender', label: 'Gender', kind: 'select', options: GENDERS },
            {
              name: 'details.stateOfOrigin',
              label: 'State of origin',
              kind: 'select',
              options: STATES,
            },
            ...address('details.residentialAddress', 'Home address'),
            {
              name: 'details.preferredCentreState',
              label: 'State where you will enrol',
              kind: 'select',
              options: STATES,
              hint: 'You must attend in person for fingerprints and a photo.',
            },
            {
              name: 'details.contactPhone',
              label: 'Phone number',
              kind: 'tel',
              autoComplete: 'tel',
            },
          ],
        },
        {
          title: 'Protected details',
          sensitive: true,
          fields: [
            {
              name: 'sensitive.dateOfBirth',
              label: 'Date of birth',
              kind: 'date',
              autoComplete: 'bday',
            },
          ],
        },
      ];
    case 'NIN_MODIFICATION':
      return [
        {
          title: 'Your details',
          fields: [
            {
              name: 'details.fullName',
              label: 'Full name (as on your NIN)',
              autoComplete: 'name',
              wide: true,
            },
            {
              name: 'details.contactPhone',
              label: 'Phone number',
              kind: 'tel',
              autoComplete: 'tel',
            },
            {
              name: 'details.field',
              label: 'What needs changing',
              kind: 'select',
              options: NIN_MODIFICATION_FIELDS.map(
                (f) =>
                  [
                    f,
                    {
                      NAME: 'Name',
                      DATE_OF_BIRTH: 'Date of birth',
                      ADDRESS: 'Address',
                      PHONE: 'Phone number',
                    }[f],
                  ] as const,
              ),
            },
            {
              name: 'details.reason',
              label: 'Why it needs changing',
              kind: 'textarea',
              wide: true,
            },
          ],
        },
        {
          title: 'Protected details',
          sensitive: true,
          fields: [
            { name: 'sensitive.nin', label: 'Your NIN', kind: 'nin', hint: NIN_HINT },
            { name: 'sensitive.currentValue', label: 'What it says now', wide: true },
            { name: 'sensitive.requestedValue', label: 'What it should say', wide: true },
          ],
        },
      ];
    case 'AFFIDAVIT':
      return [
        { title: 'About you (the deponent)', fields: deponent },
        ...(affidavitType && AFFIDAVIT_FIELDS[affidavitType]
          ? [{ title: 'Affidavit details', fields: AFFIDAVIT_FIELDS[affidavitType] }]
          : []),
      ];
  }
}

// ── Values ↔ API payload ──

function get(obj: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined),
      obj,
    );
}

function set(obj: Record<string, unknown>, path: string[], value: unknown) {
  let cur = obj;
  path.forEach((k, i) => {
    if (i === path.length - 1) cur[k] = value;
    else cur = (cur[k] ??= {}) as Record<string, unknown>;
  });
}

type Director = Record<string, unknown> & { nin?: string };

export function toPayload(type: ServiceRequestType, v: RequestFormValues): RequestFormValues {
  const details = structuredClone(v.details);
  const sensitive = structuredClone(v.sensitive);
  if (type === 'CAC_BUSINESS_NAME' && !details.commencementDate) delete details.commencementDate;
  if (type === 'CAC_LIMITED_COMPANY') {
    const directors = (details.directors as Director[] | undefined) ?? [];
    details.directors = directors.map(({ nin: _nin, ...d }) => d);
    sensitive.directorNins = directors.map((d) => d.nin ?? '');
  }
  return { productId: v.productId, details, sensitive };
}

/** Plain-language messages for the common validation failures. */
function friendly(issue: z.core.$ZodIssue, value: unknown): string {
  if (issue.code === 'invalid_type' && (value === undefined || value === '' || Number.isNaN(value)))
    return 'This is required';
  if (issue.code === 'too_small' && issue.origin === 'string')
    return value === '' || value === undefined
      ? 'This is required'
      : `Use at least ${String(issue.minimum)} characters`;
  if (issue.code === 'too_big' && issue.origin === 'string')
    return `Use at most ${String(issue.maximum)} characters`;
  if (issue.code === 'invalid_value')
    return value ? 'Choose one of the options' : 'Choose an option';
  if (issue.code === 'too_small' && issue.origin === 'number')
    return `Must be at least ${Number(issue.minimum).toLocaleString('en-NG')}`;
  return issue.message;
}

/** Maps a payload path back to the form field that holds it. */
function formPath(path: PropertyKey[]): string[] {
  const p = path.map(String);
  if (p[0] === 'sensitive' && p[1] === 'directorNins')
    return p.length > 2 ? ['details', 'directors', p[2]!, 'nin'] : ['details', 'directors', 'root'];
  return p;
}

export function requestResolver(
  type: ServiceRequestType,
  opts: { skipSensitive?: boolean } = {},
): Resolver<RequestFormValues> {
  const form = SERVICE_REQUEST_FORMS[type];
  return (values) => {
    const payload = toPayload(type, values);
    const errors: Record<string, unknown> = {};
    if (!payload.productId)
      set(errors, ['productId'], { type: 'required', message: 'Choose an option' });
    for (const part of ['details', 'sensitive'] as const) {
      if (part === 'sensitive' && opts.skipSensitive) continue;
      const r = (form[part] as z.ZodType).safeParse(payload[part]);
      if (r.success) continue;
      for (const issue of r.error.issues) {
        const path = formPath([part, ...issue.path]);
        if (get(errors, path.join('.'))) continue;
        set(errors, path, {
          type: issue.code,
          message: friendly(issue, get(payload, [part, ...issue.path].map(String).join('.'))),
        });
      }
    }
    return Object.keys(errors).length
      ? { values: {}, errors: errors as FieldErrors<RequestFormValues> }
      : { values, errors: {} };
  };
}

export function defaultValues(type: ServiceRequestType): RequestFormValues {
  const details: Record<string, unknown> = {};
  if (type === 'CAC_LIMITED_COMPANY') details.directors = [newDirector()];
  return { productId: '', details, sensitive: {} };
}

function newDirector(): Director {
  return { isShareholder: true, shares: undefined, nin: '' };
}

// ── Rendering ──

function errorAt(errors: FieldErrors<FieldValues>, name: string): string | undefined {
  const e = get(errors, name) as { message?: string } | undefined;
  return e?.message;
}

function Control({ def, form }: { def: FieldDef; form: UseFormReturn<RequestFormValues> }) {
  const error = errorAt(form.formState.errors, def.name);
  const name = def.name as never;
  const label = def.optional ? `${def.label} (optional)` : def.label;
  return (
    <Field label={label} hint={def.hint} error={error} className={cn(def.wide && 'sm:col-span-2')}>
      {(p) => {
        switch (def.kind) {
          case 'textarea':
            return <Textarea {...p} {...form.register(name)} />;
          case 'select':
            return (
              <Select {...p} defaultValue="" {...form.register(name)}>
                <option value="" disabled>
                  Choose…
                </option>
                {def.options?.map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </Select>
            );
          case 'number':
            return (
              <Input
                {...p}
                type="number"
                inputMode="numeric"
                min={0}
                step={1}
                {...form.register(name, { valueAsNumber: true })}
              />
            );
          case 'date':
            return (
              <Input {...p} type="date" autoComplete={def.autoComplete} {...form.register(name)} />
            );
          case 'nin':
            return (
              <Input
                {...p}
                inputMode="numeric"
                autoComplete="off"
                maxLength={11}
                pattern="[0-9]*"
                {...form.register(name)}
              />
            );
          default:
            return (
              <Input
                {...p}
                type={def.kind === 'tel' ? 'tel' : def.kind === 'email' ? 'email' : 'text'}
                inputMode={def.kind === 'tel' ? 'tel' : def.kind === 'email' ? 'email' : undefined}
                autoComplete={def.autoComplete}
                {...form.register(name)}
              />
            );
        }
      }}
    </Field>
  );
}

function Fieldset({
  title,
  description,
  children,
  tone,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
  tone?: 'protected';
}) {
  return (
    <fieldset
      className={cn(
        'grid gap-4 rounded-card border border-border p-4 sm:grid-cols-2',
        tone === 'protected' && 'border-primary/40 bg-primary-soft/30',
      )}
    >
      <legend className="px-1 font-semibold">{title}</legend>
      {description ? (
        <p className="-mt-2 text-sm text-muted-foreground sm:col-span-2">{description}</p>
      ) : null}
      {children}
    </fieldset>
  );
}

function Directors({
  form,
  skipSensitive,
}: {
  form: UseFormReturn<RequestFormValues>;
  skipSensitive: boolean;
}) {
  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: 'details.directors' as never,
  });
  const rootError =
    errorAt(form.formState.errors, 'details.directors.root') ??
    errorAt(form.formState.errors, 'details.directors');
  return (
    <div className="grid gap-4">
      {fields.map((f, i) => (
        <Fieldset
          key={f.id}
          title={`Director ${i + 1}`}
          description={i === 0 ? 'Every director must be 18 or older.' : undefined}
        >
          {person(`details.directors.${i}`).map((def) => (
            <Control key={def.name} def={def} form={form} />
          ))}
          {skipSensitive ? null : (
            <Control
              def={{
                name: `details.directors.${i}.nin`,
                label: 'NIN',
                kind: 'nin',
                hint: NIN_HINT,
              }}
              form={form}
            />
          )}
          <Control
            def={{
              name: `details.directors.${i}.shares`,
              label: 'Shares held',
              kind: 'number',
              hint: 'Enter 0 if this director holds no shares.',
            }}
            form={form}
          />
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input
              type="checkbox"
              className="size-4 accent-primary"
              {...form.register(`details.directors.${i}.isShareholder` as never)}
            />
            This director is also a shareholder
          </label>
          {fields.length > 1 ? (
            <Button
              type="button"
              variant="ghost"
              className="justify-self-start text-danger sm:col-span-2"
              onClick={() => remove(i)}
            >
              <Trash2 className="size-4" aria-hidden="true" /> Remove director {i + 1}
            </Button>
          ) : null}
        </Fieldset>
      ))}
      {rootError ? (
        <p role="alert" className="text-sm font-medium text-danger">
          {rootError}
        </p>
      ) : null}
      {fields.length < 5 ? (
        <Button
          type="button"
          variant="secondary"
          className="justify-self-start"
          onClick={() => append(newDirector())}
        >
          <Plus className="size-4" aria-hidden="true" /> Add a director
        </Button>
      ) : null}
    </div>
  );
}

/** The type-specific part of the form. Product choice is rendered by the page. */
export function RequestFields({
  type,
  form,
  skipSensitive = false,
}: {
  type: ServiceRequestType;
  form: UseFormReturn<RequestFormValues>;
  /** Editing a draft: protected details are not shown again (they are stored encrypted). */
  skipSensitive?: boolean;
}) {
  const affidavitType = useWatch({
    control: form.control,
    name: 'details.affidavitType' as never,
  }) as string | undefined;
  const sections = sectionsFor(type, affidavitType).filter((s) => !(skipSensitive && s.sensitive));
  return (
    <>
      {sections.map((s) => (
        <Fragment key={s.title}>
          <Fieldset
            title={s.title}
            tone={s.sensitive ? 'protected' : undefined}
            description={
              s.sensitive
                ? 'Encrypted when stored. Only the licensed partner handling your request can view it, and every view is logged.'
                : s.description
            }
          >
            {s.fields.map((def) => (
              <Control key={def.name} def={def} form={form} />
            ))}
          </Fieldset>
        </Fragment>
      ))}
      {type === 'CAC_LIMITED_COMPANY' ? (
        <Directors form={form} skipSensitive={skipSensitive} />
      ) : null}
    </>
  );
}
