'use client'

import { useRef } from 'react'
import type { ReactNode } from 'react'
import { uploadThroughServer } from '@/lib/upload-client'
import { displayFileName, UPLOAD_MAX_BYTES } from '@/lib/field-limits'
import type { NewhireDocument } from '@/types'

// The new hire's document upload, shared by the Documents page and the SIN page (work permit), so
// both look and work the same. Uploads use the server-issued signed upload flow only
// (uploadThroughServer: the server picks the path and issues a ticket), then POST /api/forms/documents,
// which checks the ticket and the stored file. Nothing here reads or writes the database or storage
// directly. Every button is type="button": the SIN page puts this inside its own <form>.

export type UploadState = {
  file: File | null
  dragging: boolean
  uploading: boolean
  error: string
  expiryDate: string
}
export const EMPTY_UPLOAD: UploadState = { file: null, dragging: false, uploading: false, error: '', expiryDate: '' }

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// The same rules as the server: PDF, JPG or PNG, 10 MB (the server checks the stored file again)
export function validateFile(f: File): string | null {
  const allowed = ['application/pdf', 'image/jpeg', 'image/png', 'image/jpg']
  if (!allowed.includes(f.type) && !f.name.match(/\.(pdf|jpg|jpeg|png)$/i)) {
    return 'Unsupported file type. Please upload a PDF, JPG, or PNG.'
  }
  if (f.size > UPLOAD_MAX_BYTES) return 'File is too large. Maximum size is 10 MB.'
  return null
}

// Signed upload, then save the document. Returns the server's answer (it says whether every required
// item is now sent); throws a friendly message on failure.
export async function uploadDocument(docType: string, docLabel: string, file: File, expiryDate: string): Promise<{ complete?: boolean }> {
  const uploaded = await uploadThroughServer('document', docType, file)
  const res = await fetch('/api/forms/documents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      document_type:  docType,
      document_label: docLabel,
      file_path:      uploaded.path,
      upload_ticket:  uploaded.ticket,
      file_name:      file.name,
      expiry_date:    expiryDate || null,
    }),
  })
  if (!res.ok) {
    const data = await res.json().catch(() => ({}))
    throw new Error(typeof data.error === 'string' ? data.error : 'Failed to save document')
  }
  return res.json().catch(() => ({}))
}

// ── Status pill: always a word (and an icon), never colour alone ──
const PILL: Record<string, { text: string; cls: string }> = {
  pending:  { text: 'Not uploaded',  cls: 'pending' },
  review:   { text: 'In review',     cls: 'review' },
  approved: { text: 'Approved',      cls: 'approved' },
  rejected: { text: 'Needs changes', cls: 'rejected' },
}
export function StatusPill({ status }: { status: string | undefined }) {
  const p = PILL[status && PILL[status] ? status : 'pending']
  return (
    <span className={`doc-pill ${p.cls}`}>
      {p.cls === 'approved' && <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>}
      {p.cls === 'review' && <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>}
      {p.cls === 'rejected' && <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/><circle cx="12" cy="12" r="10"/></svg>}
      {p.text}
    </span>
  )
}

const FileIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>
  </svg>
)
const UploadIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
  </svg>
)

// ── Drop zone: drag and drop, click, or keyboard (Enter / Space) ──
export function DropZone({
  state, onChange, inputId, label,
}: {
  state: { file: File | null; dragging: boolean; error: string }
  onChange: (patch: { file?: File | null; dragging?: boolean; error?: string }) => void
  inputId: string
  label: string        // what the file is, for screen readers ("Driver's License, front")
}) {
  const ref = useRef<HTMLInputElement>(null)

  function pick(f: File) {
    const err = validateFile(f)
    if (err) { onChange({ error: err, file: null }); return }
    onChange({ file: f, error: '' })
  }

  return (
    <div>
      {!state.file ? (
        <div
          className={`banking-upload-zone doc-drop${state.dragging ? ' dragging' : ''}`}
          role="button"
          tabIndex={0}
          aria-label={`Choose a file: ${label}. PDF, JPG or PNG, up to 10 MB`}
          aria-describedby={state.error ? `${inputId}-error` : undefined}
          onDragOver={e => { e.preventDefault(); onChange({ dragging: true }) }}
          onDragLeave={() => onChange({ dragging: false })}
          onDrop={e => { e.preventDefault(); onChange({ dragging: false }); const f = e.dataTransfer.files[0]; if (f) pick(f) }}
          onClick={() => ref.current?.click()}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ref.current?.click() } }}
        >
          <input id={inputId} ref={ref} type="file" accept=".pdf,.jpg,.jpeg,.png" hidden tabIndex={-1}
            onChange={e => { const f = e.target.files?.[0]; if (f) pick(f); e.target.value = '' }} />
          <div className="banking-upload-icon"><UploadIcon /></div>
          <div className="banking-upload-title">
            Drag and drop your file here or <span>click to browse</span>
          </div>
          <div className="banking-upload-sub">Supports PDF, JPG, PNG up to 10 MB</div>
        </div>
      ) : (
        <div className="doc-chosen">
          <FileIcon />
          <div className="doc-chosen-text">
            <div className="doc-chosen-name">{displayFileName(state.file.name)}</div>
            <div className="doc-chosen-size">{formatBytes(state.file.size)}</div>
          </div>
          <button type="button" className="banking-remove-btn" onClick={() => onChange({ file: null, error: '' })}>
            Remove
          </button>
        </div>
      )}
      {state.error && <p id={`${inputId}-error`} className="form-field-error doc-drop-error" role="alert">{state.error}</p>}
    </div>
  )
}

// ── One document's upload area: what is stored, then expiry (above), the drop zone, and the
//    upload button at the bottom right ──
export function UploadArea({
  docType, label, doc, uploadState, onUploadChange, onUpload, needsExpiry,
}: {
  docType: string
  label: string
  doc: NewhireDocument | undefined
  uploadState: UploadState
  onUploadChange: (patch: Partial<UploadState>) => void
  onUpload: () => void
  needsExpiry: boolean | 'optional'   // true: required; 'optional': shown, not required
}) {
  const isApproved = doc?.form_status === 'approved'
  const isRejected = doc?.form_status === 'rejected'
  const isReview   = doc?.form_status === 'review'
  const expiryRequired = needsExpiry === true
  const canUpload = !!uploadState.file && !uploadState.uploading && (!expiryRequired || !!uploadState.expiryDate)

  if (isApproved) {
    return (
      <div className="doc-stored approved">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
        <div>
          <div className="doc-stored-title">Document Approved</div>
          <div className="doc-stored-meta">
            {displayFileName(doc?.file_name)}{doc?.file_size ? ` · ${formatBytes(doc.file_size)}` : ''}
            {doc?.expiry_date && ` · Expires ${doc.expiry_date}`}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="doc-upload-area">
      {isRejected && (
        <div className="doc-stored rejected" role="note">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
            <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
          </svg>
          <div>
            <div className="doc-stored-title">Needs changes: please upload a new copy</div>
            {doc?.flag_reason && <div className="doc-stored-meta">{doc.flag_reason}</div>}
          </div>
        </div>
      )}

      {isReview && (
        <div className="doc-stored review">
          <FileIcon />
          <div>
            <div className="doc-stored-title">{displayFileName(doc.file_name)}</div>
            <div className="doc-stored-meta">
              {doc.file_size ? `${formatBytes(doc.file_size)} · ` : ''}Waiting on HR review. You can replace this file if needed.
            </div>
          </div>
        </div>
      )}

      {needsExpiry && (
        <div className="form-field">
          <label className="form-label" htmlFor={`exp-${docType}`}>
            Expiry Date {expiryRequired ? <span className="form-label-required">*</span> : <span className="form-label-optional">(optional)</span>}
          </label>
          <input
            id={`exp-${docType}`}
            type="date"
            className="form-input doc-expiry-input"
            value={uploadState.expiryDate}
            required={expiryRequired}
            onChange={e => onUploadChange({ expiryDate: e.target.value })}
          />
        </div>
      )}

      <DropZone state={uploadState} onChange={onUploadChange} inputId={`file-${docType}`} label={label} />

      <div className="doc-upload-actions">
        <button
          type="button"
          className="form-btn-primary doc-upload-btn"
          disabled={!canUpload}
          aria-label={`Upload ${label}`}
          onClick={onUpload}
        >
          {uploadState.uploading ? 'Uploading…' : 'Upload Document'}
          {!uploadState.uploading && <UploadIcon />}
        </button>
      </div>
    </div>
  )
}

// ── The badge in a card's header ──
export function RequirementBadge({ text, required }: { text: string; required: boolean }) {
  return <span className={required ? 'doc-req-badge' : 'doc-opt-badge'}>{text}</span>
}

// ── Card shell: icon, title, badge, description, notice; the right side shows a pill or "Not needed" ──
export function DocCardShell({
  title, badge, description, notice, aside, children, className,
}: {
  className?: string   // 'doc-card-nested' when the card sits inside another card (the SIN page)
  title: string
  badge: ReactNode
  description: string
  notice?: string
  aside?: ReactNode
  children: ReactNode
}) {
  return (
    <div className={className ? `form-section-card ${className}` : 'form-section-card'}>
      <div className="doc-card-head">
        <div className="form-section-icon navy doc-card-icon"><FileIcon /></div>
        <div className="doc-card-title-wrap">
          <div className="doc-card-title-row">
            <div className="form-section-heading">{title}</div>
            {badge}
          </div>
          <div className="form-section-heading-sub doc-card-desc">{description}</div>
          {notice && <div className="doc-card-notice" role="note">{notice}</div>}
        </div>
        {aside}
      </div>
      <div className="doc-card-body">{children}</div>
    </div>
  )
}

// ── A one-file document card (the Documents page's cards and the SIN page's work permit) ──
export function DocCard({
  docType, docLabel, description, required, oneOf, notNeeded, needsExpiry, extra, notice,
  doc, uploadState, onUploadChange, onUpload,
}: {
  docType: string
  docLabel: string
  description: string
  required: boolean
  oneOf?: boolean       // one of two accepted documents (the ID): either satisfies the requirement
  notNeeded?: boolean   // the other accepted document is already approved or waiting on HR
  needsExpiry: boolean | 'optional'
  extra?: ReactNode
  notice?: string
  doc: NewhireDocument | undefined
  uploadState: UploadState
  onUploadChange: (patch: Partial<UploadState>) => void
  onUpload: () => void
}) {
  return (
    <DocCardShell
      title={docLabel}
      badge={oneOf ? <RequirementBadge text="REQUIRED (ONE OF THE TWO)" required />
        : required ? <RequirementBadge text="REQUIRED" required />
        : <RequirementBadge text="OPTIONAL" required={false} />}
      description={description}
      notice={notice}
      aside={notNeeded && !doc ? <span className="doc-not-needed">Not needed</span> : <StatusPill status={doc?.form_status} />}
    >
      {extra}
      <UploadArea docType={docType} label={docLabel} doc={doc} uploadState={uploadState}
        onUploadChange={onUploadChange} onUpload={onUpload} needsExpiry={needsExpiry} />
    </DocCardShell>
  )
}
