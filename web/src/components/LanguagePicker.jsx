import { LANGUAGES } from "../lang/languages";
import { language, rememberLanguage, showLanguage, tr } from "../lib/tr";
import Icon from "./Icon";

/** For visitors. The account takes the choice over when they sign up or log in (lib/auth.jsx). */
export default function LanguagePicker() {
  const choose = (e) => {
    rememberLanguage(e.target.value, { newer: true });
    showLanguage();
  };
  return (
    <label className="language-picker small">
      <Icon name="globe" size={18} />
      <select aria-label={tr("Language")} value={language} onChange={choose}>
        {LANGUAGES.map((l) => <option key={l.code} value={l.code} lang={l.code}>{l.name}</option>)}
      </select>
    </label>
  );
}
