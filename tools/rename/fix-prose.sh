# Text that is stored, matched or legally parked, put back after the text pass
sed -i 's/request rejected by expert (\${refundPct}%)/request rejected by consultant (${refundPct}%)/' lib/payments/operations/refund-cause.ts
grep -rlE "request rejected by expert" __tests__ | xargs -r sed -i 's/request rejected by expert/request rejected by consultant/g'
grep -rlE "Database tier (expert|mentorship|learner)" __tests__ | xargs -r sed -i 's/Database tier expert/Database tier consultant/g; s/"Database tier mentorship"/"Database tier subscription"/g'
sed -i "s/THEN 'mentorship'/THEN 'subscription'/" lib/data/consultant-earnings-schedule.ts
sed -i 's/subscription_canceled: "a cancelled mentorship"/subscription_canceled: "a cancelled subscription"/' lib/novu/humanize.ts
sed -i 's/subscription_canceled: "Cancelled mentorship"/subscription_canceled: "Cancelled subscription"/' lib/labels/money-labels.ts
git checkout origin/dev -- lib/payments/operations/refund-policy-copy.ts prisma/seedFiles/11b-create-disputes.ts $(git ls-files '__tests__/payments/refund-policy-copy*' '__tests__/notifications/novu-shared-workflow*' '__tests__/support/session-outcome-published-copy*')
git checkout origin/dev -- $(git ls-files '__tests__/enterprise/platform-role-persona-pin*')
