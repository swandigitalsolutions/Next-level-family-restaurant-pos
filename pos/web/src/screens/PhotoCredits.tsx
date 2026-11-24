/**
 * Photo credits — public, linked from the guest QR menu.
 *
 * Some menu photos come from Wikimedia Commons under CC BY / CC BY-SA, which
 * require visible credit: the author, the licence with a link, the source,
 * and a note of the changes made. The list comes from the server
 * (GET /api/credits/photos) so it stays in step with the photos it serves.
 */
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button, EmptyState, Spinner } from "../components/ui";
import "./GuestMenu.css";

interface PhotoCredit {
  dishes: string[];
  author: string;
  license: string;
  licenseUrl: string | null;
  sourceUrl: string;
}

export function PhotoCreditsScreen() {
  const navigate = useNavigate();
  const [data, setData] = useState<{ notice: string; photos: PhotoCredit[] } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/credits/photos")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((body) => !cancelled && setData(body))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="guest">
      <header className="guest-head">
        <div className="guest-rule" aria-hidden="true" />
        <h1>Photo credits</h1>
      </header>

      <div className="guest-group">
        <Button onClick={() => navigate(-1)}>Back to the menu</Button>
      </div>

      {failed ? (
        <EmptyState icon="📷" title="Could not load the credits" hint="Please try again in a moment." />
      ) : !data ? (
        <Spinner label="Loading credits" />
      ) : (
        <section className="guest-group">
          <p className="guest-credits-notice">{data.notice}</p>
          <ul className="guest-credits">
            {data.photos.map((p) => (
              <li key={p.sourceUrl}>
                <strong>{p.dishes.join(", ")}</strong>
                <span>
                  Photo: {p.author} ·{" "}
                  {p.licenseUrl ? (
                    <a href={p.licenseUrl} target="_blank" rel="noopener noreferrer license">
                      {p.license}
                    </a>
                  ) : (
                    p.license
                  )}{" "}
                  ·{" "}
                  <a href={p.sourceUrl} target="_blank" rel="noopener noreferrer">
                    Wikimedia Commons
                  </a>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
