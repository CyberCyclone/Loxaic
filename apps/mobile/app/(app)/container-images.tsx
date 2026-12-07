import { SettingsRedirect } from '@/components/settings/SettingsRedirect';

/** An old settings address: it opens the settings panel at its page. */
export default function Redirect() {
  return <SettingsRedirect page="containerImages" />;
}
