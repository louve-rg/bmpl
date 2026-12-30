/** Small thumbnails of the handoff photos on one leg; nothing at all until there is one. */
export function PhotoThumbs({ urls, label, caption }: { urls?: string[]; label: string; caption?: string }) {
  if (!urls?.length) return null;
  return (
    <div className="mt-2">
      {caption && <p className="mb-1 text-xs text-slate-500">{caption}</p>}
      <div className="flex flex-wrap gap-2">
        {urls.map((url, i) => (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            key={i}
            src={url}
            alt={`${label} ${i + 1}`}
            className="h-16 w-16 rounded-bmpl-md border border-slate-200 object-cover"
          />
        ))}
      </div>
    </div>
  );
}
