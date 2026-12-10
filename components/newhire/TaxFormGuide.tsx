import { CRA_TD1_FORMS_URL } from '@/lib/external-links'

// Where to get a TD1 form, shown above the drop box on the Documents page's two tax form cards only.
// A plain link to the CRA page (lib/external-links.ts), opened in a new tab: no hire data, no tracking.

export const TAX_FORM_GUIDES = {
  td1_federal: {
    text: 'Get the form from the Canada Revenue Agency, fill it in, save it as a PDF, then upload it below.',
    link: 'Get the federal TD1 form',
  },
  td1_provincial: {
    text: 'Get the form for the province you will work in (Ontario TD1ON, Nova Scotia TD1NS or New Brunswick TD1NB) from the Canada Revenue Agency, fill it in, save it as a PDF, then upload it below.',
    link: 'Get your provincial TD1 form',
  },
} as const

export type TaxFormType = keyof typeof TAX_FORM_GUIDES

export function TaxFormGuide({ docType }: { docType: TaxFormType }) {
  const guide = TAX_FORM_GUIDES[docType]
  return (
    <div className="doc-guide">
      <p className="doc-guide-text">{guide.text}</p>
      <a
        className="form-btn-secondary doc-guide-link"
        href={CRA_TD1_FORMS_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        {guide.link}
        <span className="form-sr-only"> (opens in a new tab)</span>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>
        </svg>
      </a>
    </div>
  )
}
