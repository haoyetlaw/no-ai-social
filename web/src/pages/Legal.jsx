import { Fragment, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { useTitle } from "../lib/nav";
import { language } from "../lib/tr";

import privacyEn from "../legal/privacy.en";
import privacyMs from "../legal/privacy.ms";
import terms from "../legal/terms";

/** Fills in {operator}, {contact} and {privacy}. */
function Text({ children, site, ms }) {
  const support = <Link to="/support/new">{ms ? "borang sokongan" : "contact support"}</Link>;
  const parts = {
    "{operator}": site.operator_name || (ms ? "pemilik laman ini" : "the owner of this site"),
    "{contact}": site.contact_email ? <><a href={`mailto:${site.contact_email}`}>{site.contact_email}</a> {ms ? "atau" : "or"} {support}</> : support,
    "{privacy}": <Link to="/privacy">privacy policy</Link>,
  };
  return children.split(/(\{\w+\})/).map((p, i) => <Fragment key={i}>{parts[p] ?? p}</Fragment>);
}

function Document({ doc, ms, children }) {
  const [site, setSite] = useState({});
  useTitle(doc.title);
  useEffect(() => {
    api("/site").then(setSite).catch(() => {});
  }, []);
  return (
    <article className="page help-page help-article" lang={ms ? "ms" : "en"}>
      <h1 className="large-title">{doc.title}</h1>
      <p className="muted small">{ms ? "Dikemas kini" : "Updated"} {doc.updated}</p>
      {children}
      <p className="help-lede">{doc.intro}</p>
      <div className="help-text">
        {doc.sections.map(([title, ...blocks]) => (
          <section key={title}>
            <h2 className="legal-head">{title}</h2>
            {blocks.map((b, i) =>
              Array.isArray(b) ? (
                <ul key={i}>{b.map((item) => <li key={item}><Text site={site} ms={ms}>{item}</Text></li>)}</ul>
              ) : (
                <p key={i}><Text site={site} ms={ms}>{b}</Text></p>
              ),
            )}
          </section>
        ))}
      </div>
    </article>
  );
}

export function PrivacyPage() {
  const [params] = useSearchParams();
  const ms = (params.get("lang") || language) === "ms";
  return (
    <Document doc={ms ? privacyMs : privacyEn} ms={ms}>
      <p className="small">{ms ? <Link to="/privacy?lang=en" hrefLang="en" lang="en">Read in English</Link> : <Link to="/privacy?lang=ms" hrefLang="ms" lang="ms">Baca dalam Bahasa Malaysia</Link>}</p>
    </Document>
  );
}

export function TermsPage() {
  return <Document doc={terms} />;
}
