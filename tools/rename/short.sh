# short.sh <repo> <base> <new word>: collapse `x: x` pairs the rename created
cd "$1"; git diff -z --cached --name-only --diff-filter=d "$2" -- '*.ts' '*.tsx' | xargs -0 perl -0pi -e "s/(?<=[{,\\n(])(\\s*)(\\b(?:[a-z]\\w*)?(?i:$3)\\w*): \\2(?=\\s*[,}])/\$1\$2/g"
true
