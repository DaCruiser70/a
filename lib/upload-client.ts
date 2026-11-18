'use client'

// Browser side of an upload. No Supabase client and no storage access of its own: the server issues a
// signed upload URL for a path it chose (POST /api/forms/uploads), the file goes straight to that URL,
// and the form's save route confirms it with the returned path and ticket.

import { allowedTypes, fileExtension, type UploadPurpose } from '@/lib/uploads'

export type UploadedFile = { path: string; ticket: string }

// fallbackExt: the extension to use when the file name has no allowed one (e.g. from the file's type)
export async function uploadThroughServer(purpose: UploadPurpose, slot: string, file: File, fallbackExt?: string): Promise<UploadedFile> {
  const types = allowedTypes(purpose, slot)
  const nameExt = fileExtension(file.name)
  const ext = types[nameExt] ? nameExt : fallbackExt && types[fallbackExt] ? fallbackExt : ''
  const contentType = types[ext]
  if (!contentType) throw new Error('Only PDF, JPG or PNG files can be uploaded.')
  // The server reads the type from the name's extension, so the name it sees carries the right one
  const fileName = nameExt === ext ? file.name : `${file.name}.${ext}`

  const res = await fetch('/api/forms/uploads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ purpose, slot, fileName, size: file.size, contentType }),
  })
  const issued = await res.json().catch(() => ({})) as { url?: string; path?: string; ticket?: string; error?: string }
  if (!res.ok || !issued.url || !issued.path || !issued.ticket) {
    throw new Error(issued.error ?? 'Upload failed. Please try again.')
  }

  // The token is in the URL; it allows this one path only, and never an overwrite
  const put = await fetch(issued.url, {
    method: 'PUT',
    headers: {
      'content-type':  contentType,
      'cache-control': 'max-age=3600',
      'x-upsert':      'false',
      apikey:          process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '',
    },
    body: file,
  })
  if (!put.ok) throw new Error('Upload failed. Please try again.')
  return { path: issued.path, ticket: issued.ticket }
}
