// TicketRush deploy pipeline.
// Runs on throwaway Docker agents using the Jenkins instance role (no keys anywhere).
//   Any branch: build + test every service and the buyer site, terraform plan (dev)
//   main only:  plan -> manual approval -> apply the exact saved plan -> deploy the site -> smoke-test both regions
pipeline {
  agent none // each stage picks its own agent, so nothing is held open while waiting for approval

  options {
    timestamps()
    disableConcurrentBuilds()          // one deploy at a time (on top of Terraform's S3 lock)
    timeout(time: 45, unit: 'MINUTES')
    buildDiscarder(logRotator(numToKeepStr: '20'))
  }

  environment {
    TF_IN_AUTOMATION = 'true'
    AWS_REGION       = 'us-east-1'
    TF_DIR           = 'infra/envs/dev'
  }

  stages {
    stage('Build + Plan (dev)') {
      agent { label 'docker-agent' }
      steps {
        sh '''
          set -eu
          for svc in services/*/; do
            echo "=== $svc"
            (cd "$svc" && npm ci --no-audit --no-fund && npm run typecheck && npm test && npm run build)
          done
          echo "=== web/"
          (cd web && npm ci --no-audit --no-fund && npm run build)
        '''
        dir(env.TF_DIR) {
          script { tfInit() }
          sh "terraform plan -input=false -lock-timeout=60s -var app_version=${env.GIT_COMMIT.take(7)} -out=tfplan"
        }
        // The apply must use the SAME bundles (and the same site build) the plan was made from
        stash name: 'plan', includes: "${env.TF_DIR}/tfplan,services/*/dist/**,web/dist/**"
      }
    }

    stage('Approve') {
      when { branch 'main' }
      steps {
        timeout(time: 15, unit: 'MINUTES') {
          input message: 'Apply this plan to dev?', ok: 'Apply'
        }
      }
    }

    stage('Apply + Smoke test (dev)') {
      when {
        beforeAgent true // check the branch BEFORE starting an agent, so branches don't start one for nothing
        branch 'main'
      }
      agent { label 'docker-agent' }
      steps {
        unstash 'plan'
        dir(env.TF_DIR) {
          script { tfInit() }
          sh 'terraform apply -input=false -lock-timeout=60s tfplan'

          // The waiting room: with the switch on, every buyer goes through the line, so it must be OPEN.
          // Only "open" is set; the position counter and now serving are never reset, and a rate already
          // chosen (npm run queue -- open <event> <rate>) is kept.
          sh '''
            set -eu
            if [ "$(terraform output -raw admission_required)" = "true" ]; then
              now=$(date +%s)
              printf '{":true":{"BOOL":true},":rate":{"N":"50"},":now":{"N":"%s"},":zero":{"N":"0"}}' "$now" > queue-open.json
              aws dynamodb update-item --table-name "$(terraform output -json tables | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).queue))')" \
                --key '{"eventId":{"S":"demo-boston"},"buyerId":{"S":"#head"}}' \
                --update-expression "SET #open = :true, ratePerSecond = if_not_exists(ratePerSecond, :rate), nowServing = if_not_exists(nowServing, :zero), updatedAt = if_not_exists(updatedAt, :now)" \
                --expression-attribute-names '{"#open":"open"}' \
                --expression-attribute-values file://queue-open.json
              rm -f queue-open.json
              echo "WAITING ROOM: open for demo-boston (admission required)"
            else
              echo "WAITING ROOM: switch off, holds and checkouts need no pass"
            fi
          '''

          // The buyer site: its config comes from the Terraform outputs, so it always points at the real APIs
          sh '''
            set -eu
            set +x
            site=../../../web/dist
            bucket=$(terraform output -raw site_bucket)
            dist=$(terraform output -raw site_distribution_id)
            url=$(terraform output -raw site_url)
            api=$(terraform output -raw api_edge_url) # Phase 5c: the API through CloudFront, same origin as the site
            ws=$(terraform output -raw live_url_primary)

            waiting=$(terraform output -raw admission_required) # the SAME switch that makes the API require a pass
            printf '{"apiUrl":"%s","wsUrl":"%s","eventId":"demo-boston","eventName":"Demo night","venue":"Harbor Hall, Boston","date":"Saturday 19 December 2026, doors at 7 pm","waitingRoom":%s}\\n' "$api" "$ws" "$waiting" > "$site/config.json"

            # Hashed build files never change, so they're cached for a year; index.html and config.json never are
            aws s3 sync "$site/assets" "s3://$bucket/assets" --only-show-errors --cache-control "public,max-age=31536000,immutable"
            aws s3 sync "$site" "s3://$bucket" --only-show-errors --exclude "assets/*" --delete --cache-control "no-cache"
            aws cloudfront create-invalidation --distribution-id "$dist" --paths "/" "/index.html" "/config.json" --query "Invalidation.Id" --output text
            echo "site files uploaded to $bucket"

            # The live site answers over HTTPS (a brand-new DNS name can take a minute to resolve)
            code=000
            for i in $(seq 1 30); do
              code=$(curl -s -o /dev/null -w '%{http_code}' "$url/" || true)
              if [ "$code" = "200" ]; then break; fi
              sleep 10
            done
            if [ "$code" != "200" ]; then echo "expected HTTP 200 from $url, got $code"; exit 1; fi
            curl -fsS "$url/" | grep -q '<div id="root">' || { echo "the page is not the buyer site"; exit 1; }
            served=$(curl -fsS "$url/config.json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).apiUrl))')
            if [ "$served" != "$api" ]; then echo "config.json points at $served, expected $api"; exit 1; fi
            headers=$(curl -fsSI "$url/")
            for h in content-security-policy strict-transport-security x-frame-options x-content-type-options; do
              echo "$headers" | grep -qi "^$h:" || { echo "missing security header: $h"; exit 1; }
            done
            echo "SITE CHECK: PASS ($url serves the buyer site, its config and its security headers)"
          '''

          sh '''
            set -eu
            set +x # don't echo every command: keeps the log readable (and never prints the token)

            # Each region must answer, report ITS OWN region, and (for the seat map) show the demo event's 100 seats
            check() {
              url="$1"; region="$2"; seats="$3"
              body=$(curl -fsS --retry 5 --retry-delay 3 --retry-all-errors "$url")
              echo "$url -> $(echo "$body" | head -c 200)"
              echo "$body" | node -e '
                let s=""; process.stdin.on("data", d => s += d).on("end", () => {
                  const b = JSON.parse(s), [region, seats] = process.argv.slice(1);
                  if (b.region !== region) { console.error("expected region " + region + ", got " + b.region); process.exit(1); }
                  if (seats !== "-" && b.summary?.total !== Number(seats)) { console.error("expected " + seats + " seats, got " + b.summary?.total); process.exit(1); }
                });' "$region" "$seats"
            }

            # Asserts an HTTP status code
            expect_status() {
              want="$1"; shift
              got=$(curl -s -o /dev/null -w '%{http_code}' "$@")
              if [ "$got" != "$want" ]; then echo "expected HTTP $want, got $got for: $*"; exit 1; fi
              echo "HTTP $got as expected for: $(echo "$*" | sed 's/Bearer [^ ]*/Bearer ***/g; s/X-Admission-Pass:[^ ]*/X-Admission-Pass:***/g')"
            }

            # Prints one field of a JSON response
            field() {
              node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s)[process.argv[1]];process.stdout.write(v===undefined?"":String(v))})' "$1"
            }

            p=$(terraform output -raw ticketing_url_primary)
            s=$(terraform output -raw ticketing_url_secondary)
            edge=$(terraform output -raw api_edge_url)

            # The waiting room: with the switch on, holds and checkouts need an admission pass. A smoke buyer joins
            # the line (the body carries its own token), waits for its turn (at the front of a quiet line the fast
            # lane lets it straight in) and collects a pass. With the switch off, no pass is sent.
            waiting=$(terraform output -raw admission_required)
            get_pass() {
              body=$(printf '{"eventId":"demo-boston","token":"%s"}' "$1")
              curl -fsS -o /dev/null -X POST -H "Authorization: Bearer $1" -H "content-type: application/json" -d "$body" "$p/events/demo-boston/queue"
              for i in $(seq 1 60); do
                turn=$(curl -s -H "Authorization: Bearer $1" "$p/events/demo-boston/queue/me" | field yourTurn)
                if [ "$turn" = "true" ]; then
                  curl -fsS -X POST -H "Authorization: Bearer $1" "$p/events/demo-boston/queue/admit" | field pass
                  return 0
                fi
                sleep 2
              done
              echo "not admitted from the waiting room within 120 s" >&2
              return 1
            }
            # "-H X-Admission-Pass:<pass>" (no space, so it can be passed unquoted), or nothing when the switch is off
            pass_args() {
              if [ "$waiting" = "true" ]; then echo "-H X-Admission-Pass:$(get_pass "$1")"; fi
            }

            check "$(terraform output -raw hello_url_primary)"   us-east-1 -
            check "$(terraform output -raw hello_url_secondary)" us-west-2 -
            check "$p/events/demo-boston/seats" us-east-1 100
            check "$s/events/demo-boston/seats" us-west-2 100

            # The API through CloudFront (what the site uses): it answers, and the waiting room's status is served
            # from the edge cache (1 s). Two requests close together; a different edge server can miss, so try a few times.
            check "$edge/events/demo-boston/seats" us-east-1 100
            hit=""
            for i in 1 2 3 4 5; do
              curl -s -o /dev/null "$edge/events/demo-boston/queue"
              cached=$(curl -s -o /dev/null -D - "$edge/events/demo-boston/queue" | tr -d '\\r' | grep -i '^x-cache:' || true)
              case "$cached" in *Hit*) hit="$cached"; break ;; esac
              sleep 1
            done
            if [ -z "$hit" ]; then echo "the queue status was never served from the CloudFront cache"; exit 1; fi
            echo "EDGE CHECK: PASS (the API answers through CloudFront; queue status from the edge cache: $hit)"

            # AWS WAF (switchable): when it's on, the web ACL must be attached, and it must really block. AWS's common
            # rules refuse a request with no User-Agent (curl -H "User-Agent:" removes it), while every other check here
            # (curl and Node, which send one) must still pass.
            if [ "$(terraform output -raw waf_enabled)" = "true" ]; then
              acl=$(aws cloudfront get-distribution --id "$(terraform output -raw site_distribution_id)" --query "Distribution.DistributionConfig.WebACLId" --output text)
              case "$acl" in arn:aws:wafv2:*) ;; *) echo "WAF is on, but the distribution has no web ACL ($acl)"; exit 1 ;; esac
              expect_status 403 -H "User-Agent:" "$edge/events/demo-boston/seats"
              echo "WAF CHECK: PASS (web ACL attached; a request without a User-Agent is blocked at the edge)"
            else
              echo "WAF CHECK: skipped (waf_enabled = false)"
            fi

            # Buyer tokens: issued in the PRIMARY, accepted in BOTH regions (one multi-Region signing key)
            token=$(curl -fsS -X POST "$p/session" | field token)
            if [ -z "$token" ]; then echo "no token"; exit 1; fi
            for base in "$p" "$s"; do
              expect_status 401 "$base/me"                                          # no token: rejected before the authorizer runs
              expect_status 403 -H "Authorization: Bearer not.a.token" "$base/me"  # bad token: rejected by the authorizer
              me=$(curl -fsS --retry 3 --retry-delay 2 --retry-all-errors -H "Authorization: Bearer $token" "$base/me")
              echo "$base/me (token from us-east-1) -> $me"
            done

            # Holds: hold J10 in the primary, replay with the same key, a second buyer is refused,
            # the seat shows as held, release it; the standby refuses writes
            token2=$(curl -fsS -X POST "$p/session" | field token)
            P1=$(pass_args "$token")
            P2=$(pass_args "$token2")
            if [ "$waiting" = "true" ]; then
              [ -n "$P1" ] && [ -n "$P2" ] || { echo "smoke buyers got no admission pass"; exit 1; }
              echo "two smoke buyers went through the waiting room and got admission passes"
            fi
            key="smoke-$(date +%s)-$$"
            hold="$p/events/demo-boston/seats/J10/hold"

            expect_status 401 -X POST -H "Idempotency-Key: $key" "$hold"
            if [ "$waiting" = "true" ]; then
              # The pass is enforced: no pass is refused at the edge (401), another buyer's pass by the authorizer (403)
              expect_status 401 -X POST -H "Authorization: Bearer $token" -H "Idempotency-Key: ${key}-np" "$hold"
              expect_status 403 -X POST -H "Authorization: Bearer $token" $P2 -H "Idempotency-Key: ${key}-op" "$hold"
            fi
            expect_status 201 -X POST -H "Authorization: Bearer $token" $P1 -H "Idempotency-Key: $key" "$hold"
            replayed=$(curl -s -o /dev/null -D - -X POST -H "Authorization: Bearer $token" $P1 -H "Idempotency-Key: $key" "$hold" | tr -d '\\r' | grep -i '^idempotent-replayed: true' || true)
            if [ -z "$replayed" ]; then echo "expected an idempotent replay"; exit 1; fi
            echo "same Idempotency-Key replayed the original answer"
            expect_status 409 -X POST -H "Authorization: Bearer $token2" $P2 -H "Idempotency-Key: ${key}-b" "$hold"

            status=$(curl -fsS "$p/events/demo-boston/seats" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.parse(s).seats.find(x=>x.seatId==="J10").status)})')
            if [ "$status" != "held" ]; then echo "expected J10 held, got $status"; exit 1; fi
            echo "seat map shows J10 held"

            expect_status 200 -X DELETE -H "Authorization: Bearer $token" "$hold"
            expect_status 503 -X POST -H "Authorization: Bearer $token" $P1 -H "Idempotency-Key: ${key}-s" "$s/events/demo-boston/seats/J10/hold"

            # Through CloudFront too: the token, the admission pass and the idempotency key must all reach the API
            expect_status 201 -X POST -H "Authorization: Bearer $token" $P1 -H "Idempotency-Key: ${key}-edge" "$edge/events/demo-boston/seats/J06/hold"
            expect_status 200 -X DELETE -H "Authorization: Bearer $token" "$edge/events/demo-boston/seats/J06/hold"
            echo "EDGE HOLD: PASS (token, admission pass and idempotency key all passed through CloudFront)"

            # Checkout through the API: hold J08 + J09, check out with a card that is ALWAYS declined (so the demo
            # event's seats always come back), poll until the saga finishes, check the seats were released;
            # another buyer can't see the order; the standby refuses checkouts
            ckey="smoke-co-$(date +%s)-$$"
            for seat in J08 J09; do
              expect_status 201 -X POST -H "Authorization: Bearer $token" $P1 -H "Idempotency-Key: ${ckey}-$seat" "$p/events/demo-boston/seats/$seat/hold"
            done
            orderId=$(curl -fsS -X POST -H "Authorization: Bearer $token" $P1 -H "Idempotency-Key: $ckey" -H "content-type: application/json" \
              -d '{"eventId":"demo-boston","seatIds":["J08","J09"],"cardToken":"tok_decline"}' "$p/orders" | field orderId)
            if [ -z "$orderId" ]; then echo "checkout was not accepted"; exit 1; fi
            echo "checkout accepted: $orderId"

            final=""
            for i in $(seq 1 30); do
              st=$(curl -fsS -H "Authorization: Bearer $token" "$p/orders/$orderId" | field status)
              if [ "$st" != "PENDING" ]; then final="$st"; break; fi
              sleep 1
            done
            if [ "$final" != "FAILED" ]; then echo "expected the declined order to end FAILED, got ${final:-still PENDING}"; exit 1; fi
            reason=$(curl -fsS -H "Authorization: Bearer $token" "$p/orders/$orderId" | field failureReason)
            echo "declined checkout ended FAILED ($reason)"

            back=$(curl -fsS "$p/events/demo-boston/seats" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.parse(s).seats.filter(x=>x.seatId==="J08"||x.seatId==="J09").map(x=>x.status).join(","))})')
            if [ "$back" != "available,available" ]; then echo "expected J08,J09 available again, got $back"; exit 1; fi
            echo "seats J08 + J09 were released by the saga"

            expect_status 404 -H "Authorization: Bearer $token2" "$p/orders/$orderId"
            expect_status 503 -X POST -H "Authorization: Bearer $token" $P1 -H "Idempotency-Key: ${ckey}-s" -H "content-type: application/json" \
              -d '{"eventId":"demo-boston","seatIds":["J08"],"cardToken":"tok_decline"}' "$s/orders"

            # Live seat map: both regions accept a WebSocket for a valid event and refuse an invalid one
            node ../../../services/ticketing/scripts/ws-check.ts "$(terraform output -raw live_url_primary)" demo-boston
            node ../../../services/ticketing/scripts/ws-check.ts "$(terraform output -raw live_url_secondary)" demo-boston

            # Seat changes reach viewers in BOTH regions: hold J07 in the primary, watch it arrive live on both sockets
            node ../../../services/ticketing/scripts/live-check.ts "$p" "$(terraform output -raw live_url_primary)" "$(terraform output -raw live_url_secondary)" demo-boston J07
          '''
        }
      }
    }
  }
}

// Backend and account come from the instance role at run time: no secrets in Git or Jenkins.
def tfInit() {
  sh '''
    set -eu
    ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
    printf 'bucket = "ticketrush-tfstate-%s"\n' "$ACCOUNT_ID" > backend.hcl
    printf 'account_id = "%s"\n' "$ACCOUNT_ID" > terraform.tfvars
    terraform init -input=false -backend-config=backend.hcl
  '''
}