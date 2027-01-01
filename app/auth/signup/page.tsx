import type { Metadata } from "next";

import { AuthHeader } from "@/components/auth/AuthPage";
import { AuthSidePanel } from "@/components/auth/AuthSidePanel";
import { SignUpForm } from "./SignUpForm";

export const metadata: Metadata = { title: "Create your account" };

export const revalidate = 3600;

// The panel sits outside the form's Suspense boundary so it is in the static HTML.
export default function Page() {
  return (
    <div className="flex min-h-screen flex-col lg:grid lg:grid-cols-2">
      <AuthSidePanel variant="signup" />
      <div className="flex min-w-0 flex-1 flex-col">
        <AuthHeader className="lg:hidden" />
        <main className="mx-auto flex w-full max-w-[36rem] flex-1 flex-col justify-center gap-5 px-4 py-8 md:px-8 lg:py-12">
          <SignUpForm />
        </main>
      </div>
    </div>
  );
}
