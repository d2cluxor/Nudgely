'use client';

import { useActionState, useState } from 'react';
import {
  BENCHMARK_CATEGORIES,
  BIGQUERY_ACCESS_STEPS,
  BIGQUERY_LOCATIONS,
  S3_REGIONS,
  WAREHOUSE_ALERT_AFTER,
  WAREHOUSE_TABLES,
  WAREHOUSE_TABLE_NAMES,
  s3IamPolicy,
  type WarehouseTableName,
} from '@nudgely/core';
import type { FormState } from '@/app/actions';
import type { WarehouseConnectState } from '@/app/warehouse-actions';
import { CopyValue } from './partner-forms';

type Action = (prev: FormState, form: FormData) => Promise<FormState>;

const inputCls =
  'mt-1 block min-h-11 w-full rounded-md border border-border-input bg-bg px-3 shadow-xs disabled:opacity-70';
const btnCls =
  'inline-flex min-h-11 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60';

function Text({
  id,
  name,
  label,
  hint,
  defaultValue,
  required = true,
  type = 'text',
  placeholder,
  onChange,
}: {
  id: string;
  name: string;
  label: string;
  hint?: string;
  defaultValue?: string;
  required?: boolean;
  type?: string;
  placeholder?: string;
  onChange?: (v: string) => void;
}) {
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        name={name}
        type={type}
        required={required}
        defaultValue={defaultValue}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        onChange={onChange ? (e) => onChange(e.target.value) : undefined}
        aria-describedby={hint ? `${id}-hint` : undefined}
        className={`${inputCls} font-mono text-sm`}
      />
      {hint ? (
        <p id={`${id}-hint`} className="mt-1 text-sm text-fg-subtle">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/** Schedule, personal data and tables: shared by the connect forms and the settings form. */
function ExportOptions({
  prefix,
  schedule = 'daily',
  includePii = false,
  tables = [...WAREHOUSE_TABLE_NAMES],
  canPii,
}: {
  prefix: string;
  schedule?: string;
  includePii?: boolean;
  tables?: WarehouseTableName[];
  canPii: boolean;
}) {
  return (
    <>
      <fieldset>
        <legend className="text-sm font-medium">How often</legend>
        <div className="mt-1 flex flex-wrap gap-4 text-sm">
          {[
            ['daily', 'Every day (around 2 am IST)'],
            ['hourly', 'Every hour'],
          ].map(([v, l]) => (
            <label key={v} className="flex items-center gap-2">
              <input type="radio" name="schedule" value={v} defaultChecked={schedule === v} /> {l}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="flex items-start gap-2">
        <input
          id={`${prefix}-pii`}
          type="checkbox"
          name="includePii"
          defaultChecked={includePii}
          disabled={!canPii}
          className="mt-1 size-4"
        />
        <label htmlFor={`${prefix}-pii`} className="text-sm">
          <span className="font-medium">Include personal data</span> (names, phone numbers, emails,
          city).{' '}
          <span className="text-fg-muted">
            Off: phone and email are sent only as hashes you can still match on. Personal data is
            only ever in the contacts table.
            {canPii ? '' : ' Only the owner or an admin can turn this on.'}
          </span>
        </label>
      </div>
      <details className="rounded-md border border-border p-3">
        <summary className="cursor-pointer text-sm font-medium">Tables to export</summary>
        <div className="mt-2 grid gap-1 text-sm sm:grid-cols-2">
          {WAREHOUSE_TABLE_NAMES.map((t) => (
            <label key={t} className="flex items-center gap-2">
              <input type="checkbox" name="tables" value={t} defaultChecked={tables.includes(t)} />
              {WAREHOUSE_TABLES[t].label}{' '}
              <span className="font-mono text-xs text-fg-subtle">{t}</span>
            </label>
          ))}
        </div>
        <p className="mt-2 text-xs text-fg-muted">
          Erased contacts always go with contacts, so you can delete them from older copies.
        </p>
      </details>
    </>
  );
}

function Created({ hashKey }: { hashKey: string }) {
  return (
    <div
      className="space-y-3 rounded-md border border-success bg-success-bg p-4"
      role="status"
      data-testid="warehouse-created"
    >
      <p className="text-sm font-semibold">
        Connected. The first export (all your data so far) starts within a few minutes.
      </p>
      <p className="text-sm">
        This is your hash key. Phone numbers and emails are sent as HMAC-SHA256 with it, so you can
        hash your own lists the same way and match them. Copy it now: it is shown only once.
      </p>
      <CopyValue value={hashKey} label="Hash key" testId="warehouse-hash-key" />
    </div>
  );
}

function Residency({ india }: { india: boolean }) {
  return (
    <p
      className={`text-sm ${india ? 'text-fg-muted' : 'rounded-md border border-warning bg-warning-bg p-3'}`}
      data-testid="residency-note"
    >
      {india
        ? 'Data stays in India: this region is in India.'
        : 'This region is outside India. Your customers’ data will be stored abroad; check this fits your privacy notice and the DPDP Act rules for your brand. Mumbai or Hyderabad (S3), or Mumbai or Delhi (BigQuery), keep it in India.'}
    </p>
  );
}

export function ConnectS3Form({
  action,
  canPii,
}: {
  action: (prev: WarehouseConnectState, form: FormData) => Promise<WarehouseConnectState>;
  canPii: boolean;
}) {
  const [state, run, pending] = useActionState(action, {});
  const [bucket, setBucket] = useState(state.values?.bucket ?? '');
  const [prefix, setPrefix] = useState(state.values?.prefix || 'nudgely');
  const [region, setRegion] = useState(state.values?.region || 'ap-south-1');
  if (state.hashKey) return <Created hashKey={state.hashKey} />;
  const v = state.values ?? {};
  return (
    <form action={run} className="space-y-4" data-testid="connect-s3">
      <div className="grid gap-4 sm:grid-cols-2">
        <Text
          id="s3-bucket"
          name="bucket"
          label="Bucket name"
          defaultValue={v.bucket}
          placeholder="chaico-data"
          onChange={setBucket}
        />
        <Text
          id="s3-prefix"
          name="prefix"
          label="Folder"
          defaultValue={v.prefix || 'nudgely'}
          onChange={setPrefix}
          required={false}
        />
        <div>
          <label htmlFor="s3-region" className="block text-sm font-medium">
            Region
          </label>
          <select
            id="s3-region"
            name="region"
            value={region}
            onChange={(e) => setRegion(e.target.value)}
            className={inputCls}
          >
            {S3_REGIONS.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
          </select>
        </div>
        <Text
          id="s3-endpoint"
          name="endpoint"
          label="Endpoint (only for Cloudflare R2 or other S3-compatible storage)"
          defaultValue={v.endpoint}
          placeholder="https://<account id>.r2.cloudflarestorage.com"
          required={region === 'auto'}
        />
      </div>
      <Residency india={S3_REGIONS.some((r) => r.id === region && r.india)} />
      <fieldset>
        <legend className="text-sm font-medium">File format</legend>
        <div className="mt-1 flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="format"
              value="parquet"
              defaultChecked={v.format !== 'ndjson'}
            />{' '}
            Parquet (best for Athena, Spark, Snowflake)
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="format"
              value="ndjson"
              defaultChecked={v.format === 'ndjson'}
            />{' '}
            JSON lines
          </label>
        </div>
      </fieldset>
      <details className="rounded-md border border-border p-3" open>
        <summary className="cursor-pointer text-sm font-medium">
          Create a key that can only write to this folder
        </summary>
        <p className="mt-2 text-sm text-fg-muted">
          In AWS IAM, create a user just for Nudgely and attach only this policy. It can add files
          to the folder and nothing else: it cannot read, list or delete anything. (For R2, create
          an API token with “Object Read &amp; Write” on this bucket only.)
        </p>
        <pre
          className="mt-2 overflow-x-auto rounded-md border border-border-input bg-surface p-3 font-mono text-xs"
          data-testid="s3-policy"
        >
          {s3IamPolicy(bucket || '<bucket>', prefix || 'nudgely')}
        </pre>
      </details>
      <div className="grid gap-4 sm:grid-cols-2">
        <Text id="s3-key" name="accessKeyId" label="Access key id" defaultValue={v.accessKeyId} />
        <Text
          id="s3-secret"
          name="secretAccessKey"
          label="Secret access key"
          type="password"
          hint="Kept encrypted. We never show it again."
        />
      </div>
      <ExportOptions prefix="s3" schedule={v.schedule || 'daily'} canPii={canPii} />
      {state.error ? (
        <p role="alert" className="text-sm text-danger">
          {state.error}
        </p>
      ) : null}
      <button type="submit" disabled={pending} className={btnCls}>
        {pending ? 'Checking the key…' : 'Check and connect'}
      </button>
    </form>
  );
}

export function ConnectBigQueryForm({
  action,
  canPii,
}: {
  action: (prev: WarehouseConnectState, form: FormData) => Promise<WarehouseConnectState>;
  canPii: boolean;
}) {
  const [state, run, pending] = useActionState(action, {});
  const [location, setLocation] = useState(state.values?.location || 'asia-south1');
  if (state.hashKey) return <Created hashKey={state.hashKey} />;
  const v = state.values ?? {};
  return (
    <form action={run} className="space-y-4" data-testid="connect-bigquery">
      <ol className="list-decimal space-y-1 pl-5 text-sm text-fg-muted">
        {BIGQUERY_ACCESS_STEPS.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      <div className="grid gap-4 sm:grid-cols-2">
        <Text
          id="bq-project"
          name="projectId"
          label="Project id"
          defaultValue={v.projectId}
          placeholder="chaico-data"
        />
        <Text
          id="bq-dataset"
          name="dataset"
          label="Dataset"
          defaultValue={v.dataset || 'nudgely'}
        />
        <div>
          <label htmlFor="bq-location" className="block text-sm font-medium">
            Dataset location
          </label>
          <select
            id="bq-location"
            name="location"
            value={location}
            onChange={(e) => setLocation(e.target.value)}
            className={inputCls}
          >
            {BIGQUERY_LOCATIONS.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <Residency india={BIGQUERY_LOCATIONS.some((r) => r.id === location && r.india)} />
      <div>
        <label htmlFor="bq-sa" className="block text-sm font-medium">
          Service account key (JSON)
        </label>
        <textarea
          id="bq-sa"
          name="serviceAccountJson"
          required
          rows={5}
          spellCheck={false}
          autoComplete="off"
          placeholder='{"type": "service_account", ...}'
          className={`${inputCls} py-2 font-mono text-xs`}
        />
        <p className="mt-1 text-sm text-fg-subtle">Kept encrypted. We never show it again.</p>
      </div>
      <ExportOptions prefix="bq" schedule={v.schedule || 'daily'} canPii={canPii} />
      {state.error ? (
        <p role="alert" className="text-sm text-danger">
          {state.error}
        </p>
      ) : null}
      <button type="submit" disabled={pending} className={btnCls}>
        {pending ? 'Checking the key…' : 'Check and connect'}
      </button>
    </form>
  );
}

export function ExportSettingsForm({
  action,
  schedule,
  includePii,
  tables,
  canPii,
  prefix,
  alertAfterFailures,
}: {
  action: Action;
  schedule: string;
  includePii: boolean;
  tables: WarehouseTableName[];
  canPii: boolean;
  prefix: string;
  alertAfterFailures: number;
}) {
  const [state, run, pending] = useActionState(action, {});
  return (
    <form action={run} className="space-y-3">
      <ExportOptions
        prefix={prefix}
        schedule={schedule}
        includePii={includePii}
        tables={tables}
        canPii={canPii}
      />
      <div>
        <label htmlFor={`${prefix}-alert`} className="block text-sm font-medium">
          Alert me after this many failed runs in a row
        </label>
        <input
          id={`${prefix}-alert`}
          name="alertAfterFailures"
          type="number"
          inputMode="numeric"
          required
          min={WAREHOUSE_ALERT_AFTER.min}
          max={WAREHOUSE_ALERT_AFTER.max}
          step={1}
          defaultValue={alertAfterFailures}
          className={`${inputCls} max-w-24`}
        />
        <p className="mt-1 text-sm text-fg-subtle">
          From {WAREHOUSE_ALERT_AFTER.min} to {WAREHOUSE_ALERT_AFTER.max}. Usually{' '}
          {WAREHOUSE_ALERT_AFTER.default}. Hourly exports often fail once and fix themselves on the
          next run, so a higher number means fewer false alarms.
        </p>
      </div>
      {!canPii && includePii ? <input type="hidden" name="includePii" value="on" /> : null}
      {state.error ? (
        <p role="alert" className="text-sm text-danger">
          {state.error}
        </p>
      ) : state.ok ? (
        <p role="status" className="text-sm text-success">
          Saved.
        </p>
      ) : null}
      <button type="submit" disabled={pending} className={btnCls}>
        {pending ? 'Saving…' : 'Save'}
      </button>
    </form>
  );
}

export function BenchmarkSettingsForm({
  action,
  category,
  contribute,
  canEdit,
}: {
  action: Action;
  category: string | null;
  contribute: boolean;
  canEdit: boolean;
}) {
  const [state, run, pending] = useActionState(action, {});
  return (
    <form action={run} className="space-y-4" data-testid="benchmark-settings">
      <div>
        <label htmlFor="bm-category" className="block text-sm font-medium">
          What do you sell?
        </label>
        <select
          id="bm-category"
          name="category"
          defaultValue={category ?? ''}
          disabled={!canEdit}
          className={inputCls}
        >
          <option value="">Choose a category</option>
          {BENCHMARK_CATEGORIES.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
        <p className="mt-1 text-sm text-fg-subtle">
          We compare you with brands that sell the same kind of thing.
        </p>
      </div>
      <div className="flex items-start gap-2">
        <input
          id="bm-contribute"
          type="checkbox"
          name="contribute"
          defaultChecked={contribute}
          disabled={!canEdit}
          className="mt-1 size-4"
        />
        <label htmlFor="bm-contribute" className="text-sm">
          <span className="font-medium">Add my brand’s numbers to the anonymous benchmarks</span>
          <span className="block text-fg-muted">
            Only rates go in (never customers, messages or your name), and only groups of 10 or more
            brands are shown, as middle values. If you turn this off, your numbers are removed and
            you won’t see benchmarks either.
          </span>
        </label>
      </div>
      {state.error ? (
        <p role="alert" className="text-sm text-danger">
          {state.error}
        </p>
      ) : state.ok ? (
        <p role="status" className="text-sm text-success">
          Saved.
        </p>
      ) : null}
      {canEdit ? (
        <button type="submit" disabled={pending} className={btnCls}>
          {pending ? 'Saving…' : 'Save'}
        </button>
      ) : (
        <p className="text-sm text-fg-muted">Only the owner or an admin can change this.</p>
      )}
    </form>
  );
}
