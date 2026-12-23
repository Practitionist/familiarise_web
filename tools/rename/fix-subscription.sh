sed -i 's#"subscriptions/\[mentorshipId\]"#"mentorships/[mentorshipId]"#' __tests__/payments/settlement-currency-whole-row-readers.test.ts
f=$(git ls-files '__tests__/backoffice/*-tab-cancel*'); sed -i 's/\(for (const gone of \[.*\)"Mentorship"/\1"Subscription"/' $f
