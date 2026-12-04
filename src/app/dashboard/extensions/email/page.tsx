import { Suspense } from "react";
import { EmailExtensionClient } from "@/components/extensions/EmailExtensionClient";
import { getServerI18n } from "@/i18n/server";
import { emailT } from "@/lib/extensions/email/copy";

export async function generateMetadata() {
  const { locale } = await getServerI18n();
  return { title: emailT(locale, "page.title") };
}

export default function EmailExtensionPage() {
  return (
    <div className="col-span-3 mx-auto w-full max-w-2xl px-4 py-6">
      <Suspense>
        <EmailExtensionClient />
      </Suspense>
    </div>
  );
}
