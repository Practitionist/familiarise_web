sed -i 's/"ConsultantPayout"/"ExpertPayout"/g' __tests__/payments/payout-reconcile-rotation.test.ts
f=$(git ls-files '__tests__/dashboard/landing-and-go*'); sed -i 's#tree.startsWith("/dashboard/consult")#/^\\/dashboard\\/(consultee|expert)\\//.test(tree)#' $f
f=$(git ls-files '__tests__/backoffice/*-tab-cancel*'); sed -i 's/\(for (const gone of \["[A-Za-z]*", \)"Expert"/\1"Consultant"/' $f
git grep -l 'Database tier consultant' -- __tests__ | xargs -r sed -i 's/Database tier consultant/Database tier expert/g'
f=$(git ls-files '__tests__/dashboard/nav-targets-resolve*'); sed -i 's#"consultant/\[expertId\]#"expert/[expertId]#' $f
git grep -lE '%2Fdashboard%2Fconsultant' -- __tests__ | xargs -r sed -i 's/%2Fdashboard%2Fconsultant/%2Fdashboard%2Fexpert/g'
