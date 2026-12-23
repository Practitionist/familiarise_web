f=$(git ls-files '__tests__/dashboard/nav-targets-resolve*'); sed -i 's#"consultee/\[learnerId\]/(features)"#"learner/[learnerId]/(features)"#' $f
sed -i 's/consultee_dashboard_error/learner_dashboard_error/' "app/dashboard/learner/[learnerId]/error.tsx"
f=$(git ls-files '__tests__/dashboard/landing-and-go*'); sed -i 's#tree.startsWith("/dashboard/consult")#/^\\/dashboard\\/(learner|consultant)\\//.test(tree)#' $f
f=$(git ls-files '__tests__/backoffice/*-tab-cancel*'); sed -i 's/for (const gone of \["Learner"/for (const gone of ["Consultee"/' $f
