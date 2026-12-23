export const HELP_URL = "https://mchen-feedback.vercel.app/new?project=splitwisest&private=1";

export function HelpLink({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    // noreferrer: the feedback board is another site and must not learn which Splitsies page the person came from.
    <a href={HELP_URL} target="_blank" rel="noopener noreferrer" className={className}>
      {children}
    </a>
  );
}
