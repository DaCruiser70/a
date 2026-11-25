'use client'

import { useEffect, useState } from 'react'
import { uploadThroughServer } from '@/lib/upload-client'
import { displayFileName, UPLOAD_MAX_BYTES } from '@/lib/field-limits'
import type { NewhireDocument } from '@/types'

// The work permit upload on the SIN page (shown when the SIN starts with 9). The same signed-upload
// flow and file rules as the Documents page: the server picks the path, checks the ticket and the
// stored file (PDF, JPG or PNG, 10 MB), and saves it as the 'work_permit' document. The same slot
// appears on the Documents page. The expiry date is optional.

const STATUS_TEXT: Record<string, string> = {
  review:   'Uploaded, waiting on HR',
  approved: 'Approved by HR',
  rejected: 'HR asked for a new copy',
}

export default function WorkPermitUpload() {
  const [doc, setDoc]         = useState<NewhireDocument | null>(null)
  const [loaded, setLoaded]   = useState(false)
  const [file, setFile]       = useState<File | null>(null)
  const [expiry, setExpiry]   = useState('')
  const [busy, setBusy]       = useState(false)
  const [error, setError]     = useState('')
  const [done, setDone]       = useState(false)

  async function load() {
    const res = await fetch('/api/forms/documents', { cache: 'no-store' }).catch(() => null)
    const data = res?.ok ? await res.json().catch(() => null) : null
    setDoc((data?.documents as NewhireDocument[] | undefined)?.find(d => d.document_type === 'work_permit') ?? null)
    setLoaded(true)
  }
  useEffect(() => { load() }, [])

  function pick(f: File | null) {
    setError('')
    setDone(false)
    if (!f) { setFile(null); return }
    if (!/\.(pdf|jpe?g|png)$/i.test(f.name)) { setFile(null); setError('Upload a PDF, JPG or PNG.'); return }
    if (f.size > UPLOAD_MAX_BYTES) { setFile(null); setError('That file is larger than 10 MB.'); return }
    setFile(f)
  }

  async function upload() {
    if (!file) return
    setBusy(true)
    setError('')
    try {
      const uploaded = await uploadThroughServer('document', 'work_permit', file)
      const res = await fetch('/api/forms/documents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          document_type: 'work_permit', document_label: 'Work Permit',
          file_path: uploaded.path, upload_ticket: uploaded.ticket, file_name: file.name, expiry_date: expiry || null,
        }),
      })
      if (!res.ok) {
        const out = await res.json().catch(() => ({}))
        throw new Error(out.error ?? 'The work permit could not be saved. Please try again.')
      }
      setFile(null)
      setExpiry('')
      setDone(true)
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The work permit could not be saved. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  const approved = doc?.form_status === 'approved'

  return (
    <div className="form-field work-permit-upload" aria-busy={!loaded}>
      <div className="form-label" id="work-permit-heading">
        Work permit <span className="form-label-required" aria-hidden="true">*</span><span className="form-sr-only">(required)</span>
      </div>
      {doc && (
        <p className="form-input-hint" role="status">
          {displayFileName(doc.file_name)}: {STATUS_TEXT[doc.form_status] ?? 'Uploaded'}
          {doc.form_status === 'rejected' && doc.flag_reason ? `. ${doc.flag_reason}` : ''}
        </p>
      )}
      {!approved && (
        <>
          <label className="form-label" htmlFor="work-permit-file">
            {doc ? 'Replace the file' : 'Your work permit'} (PDF, JPG or PNG, up to 10 MB)
          </label>
          <input id="work-permit-file" className="form-input" type="file" accept=".pdf,.jpg,.jpeg,.png"
            aria-describedby={error ? 'work-permit-error' : undefined}
            onChange={e => pick(e.target.files?.[0] ?? null)} />
          <label className="form-label" htmlFor="work-permit-expiry">
            Expiry date <span className="form-label-optional">(optional)</span>
          </label>
          <input id="work-permit-expiry" className="form-input" type="date" value={expiry} onChange={e => setExpiry(e.target.value)} style={{ maxWidth: '220px' }} />
          {error && <p id="work-permit-error" className="form-field-error" role="alert">{error}</p>}
          {done && <p className="form-input-hint" role="status">Work permit uploaded. HR will review it.</p>}
          <div>
            <button type="button" className="form-btn-secondary" disabled={!file || busy} onClick={upload}>
              {busy ? 'Uploading…' : 'Upload work permit'}
            </button>
          </div>
        </>
      )}
    </div>
  )
}
