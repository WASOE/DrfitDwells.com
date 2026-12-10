/**
 * PM2 process definitions for Drift & Dwells.
 *
 * Production confirmation backlog worker (authoritative consumer):
 *   pm2 start ecosystem.config.cjs --only driftdwells-confirmation-worker --env production
 *
 * Keep BOOKING_CONFIRMATION_DELIVERY_WORKER_ENABLED unset/0 on the API process.
 *
 * B8F5B accommodation hold expiry worker (not enabled — production index step required):
 *   pm2 start ecosystem.config.cjs --only driftdwells-accommodation-hold-expiry-worker
 * Keep ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE unset/0 until index ensure + ops review.
 */
module.exports = {
  apps: [
    {
      name: 'driftdwells-checkout-finalization-worker',
      cwd: __dirname,
      script: 'server/scripts/runCheckoutFinalizationWorker.js',
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      restart_delay: 5000,
      max_restarts: 20,
      min_uptime: '10s',
      kill_timeout: 10000,
      env: {
        NODE_ENV: 'development',
        FINALIZE_JOB_EXECUTE: '0',
        FINALIZE_WORKER_SEND_CONFIRMATION: '0'
      },
      env_production: {
        NODE_ENV: 'production',
        FINALIZE_JOB_EXECUTE: '1',
        FINALIZE_WORKER_SEND_CONFIRMATION: '0'
      }
    },
    {
      name: 'driftdwells-paid-checkout-reconciler',
      cwd: __dirname,
      script: 'server/scripts/runPaidCheckoutReconciler.js',
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      restart_delay: 5000,
      max_restarts: 20,
      min_uptime: '10s',
      kill_timeout: 10000,
      env: {
        NODE_ENV: 'development',
        PAID_CHECKOUT_RECONCILE_TICK_MS: '60000',
        PAID_CHECKOUT_RECONCILE_BATCH_SIZE: '50'
      },
      env_production: {
        NODE_ENV: 'production',
        PAID_CHECKOUT_RECONCILE_TICK_MS: '60000',
        PAID_CHECKOUT_RECONCILE_BATCH_SIZE: '50'
      }
    },
    {
      name: 'driftdwells-cabin-priority-email-worker',
      cwd: __dirname + '/server',
      script: 'scripts/runCabinPriorityEmailWorker.js',
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      restart_delay: 10000,
      max_restarts: 20,
      min_uptime: '10s',
      kill_timeout: 10000,
      env: {
        NODE_ENV: 'development',
        CABIN_PRIORITY_EMAIL_WORKER_ENABLED: '0'
      },
      env_production: {
        NODE_ENV: 'production',
        CABIN_PRIORITY_EMAIL_WORKER_ENABLED: '1'
      }
    },
    {
      name: 'driftdwells-ops-push-worker',
      // cwd is server/ so dotenv loads the protected server/.env.
      cwd: __dirname + '/server',
      script: 'scripts/runOpsPushWorker.js',
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      restart_delay: 5000,
      max_restarts: 20,
      min_uptime: '10s',
      kill_timeout: 10000,
      env: {
        NODE_ENV: 'development',
        OPS_PUSH_SCHEDULER_WORKER_ENABLED: '0'
      },
      env_production: {
        NODE_ENV: 'production',
        OPS_PUSH_SCHEDULER_WORKER_ENABLED: '1'
      }
    },
    {
      name: 'driftdwells-confirmation-worker',
      cwd: __dirname,
      script: 'server/scripts/runBookingConfirmationDeliveryWorker.js',
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 20,
      min_uptime: '10s',
      kill_timeout: 10000,
      env: {
        NODE_ENV: 'development',
        BOOKING_CONFIRMATION_DELIVERY_WORKER_ENABLED: '0'
      },
      env_production: {
        NODE_ENV: 'production',
        BOOKING_CONFIRMATION_DELIVERY_WORKER_ENABLED: '1'
      }
    },
    {
      name: 'driftdwells-accommodation-hold-expiry-worker',
      cwd: __dirname,
      script: 'server/scripts/runAccommodationCheckoutHoldExpiryWorker.js',
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      // 0 = disabled clean stop; 78 = permanent index/readiness stop (do not restart).
      // Unexpected failures (e.g. 1) may restart with bounded delay/backoff.
      stop_exit_codes: [0, 78],
      restart_delay: 15000,
      exp_backoff_restart_delay: 1000,
      max_restarts: 10,
      min_uptime: '10s',
      kill_timeout: 10000,
      env: {
        NODE_ENV: 'development',
        ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE: '0'
      },
      env_production: {
        NODE_ENV: 'production',
        // Disabled until production index ensure + explicit ops enablement.
        ACCOMMODATION_CHECKOUT_HOLD_EXPIRY_EXECUTE: '0'
      }
    },
    {
      name: 'driftdwells-build-enquiry-email-worker',
      cwd: __dirname,
      script: 'server/scripts/runBuildEnquiryEmailWorker.js',
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      restart_delay: 5000,
      max_restarts: 20,
      min_uptime: '10s',
      kill_timeout: 15000,
      env: {
        NODE_ENV: 'development',
        BUILD_ENQUIRY_EMAIL_WORKER_ENABLED: '0'
      },
      env_production: {
        NODE_ENV: 'production',
        // Keep 0 until cutover: enable explicitly after indexes + SMTP verify.
        BUILD_ENQUIRY_EMAIL_WORKER_ENABLED: '0'
      }
    },
    {
      name: 'driftdwells-corporate-gift-lead-worker',
      cwd: __dirname,
      script: 'server/scripts/runCorporateGiftLeadWorker.js',
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      restart_delay: 5000,
      max_restarts: 20,
      min_uptime: '10s',
      kill_timeout: 15000,
      env: { NODE_ENV: 'development' },
      env_production: { NODE_ENV: 'production' }
    },
    {
      // Dedicated Arrival Automation V2 worker.
      // Development stays parked. Production is guest-wide: a restart or
      // deploy must not return these flags to 0 or to a staff allowlist.
      // The API process keeps the scheduler, dispatcher, and orchestrator off.
      name: 'driftdwells-arrival-automation-worker',
      cwd: __dirname,
      script: 'server/scripts/runArrivalAutomationWorker.js',
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      // 78 = permanent config refusal (do not thrash).
      stop_exit_codes: [0, 78],
      restart_delay: 10000,
      exp_backoff_restart_delay: 1000,
      max_restarts: 10,
      min_uptime: '10s',
      kill_timeout: 15000,
      env: {
        NODE_ENV: 'development',
        // Default OFF — never hardcode activation ON in ecosystem.
        // Staff/guest cutover sets these to 1 via explicit pm2 env override.
        ARRIVAL_EMAIL_V2: '0',
        ARRIVAL_AUTOMATION_V2: '0',
        ARRIVAL_AUTOMATION_WORKER_MODE: '1',
        MESSAGE_SCHEDULER_WORKER_ENABLED: '0',
        MESSAGE_DISPATCHER_ENABLED: '0',
        MESSAGE_ORCHESTRATOR_ENABLED: '0',
        ARRIVAL_AUTOMATION_WORKER_EMAIL_ALLOWLIST: 'jose@driftdwells.com',
        ARRIVAL_ACCESS_EMAIL_V2: '0'
      },
      env_production: {
        NODE_ENV: 'production',
        ARRIVAL_EMAIL_V2: '1',
        ARRIVAL_AUTOMATION_V2: '1',
        ARRIVAL_ACCESS_EMAIL_V2: '1',
        ARRIVAL_AUTOMATION_WORKER_MODE: '1',
        MESSAGE_SCHEDULER_WORKER_ENABLED: '1',
        MESSAGE_DISPATCHER_ENABLED: '0',
        MESSAGE_ORCHESTRATOR_ENABLED: '0',
        ARRIVAL_AUTOMATION_WORKER_ALLOW_ALL_GUESTS: '1'
      }
    },
    {
      // Split-payment collection worker. Pinned in the ecosystem so every
      // release can start it from the same versioned directory as the API.
      name: 'driftdwells-split-payment-collection-worker',
      cwd: __dirname,
      script: 'server/scripts/runSplitPaymentCollectionWorker.js',
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      restart_delay: 10000,
      max_restarts: 10,
      min_uptime: '10s',
      kill_timeout: 15000,
      env: {
        NODE_ENV: 'development',
        SPLIT_PAYMENT_COLLECTION_WORKER_ENABLED: 'false'
      },
      env_production: {
        NODE_ENV: 'production',
        SPLIT_PAYMENT_COLLECTION_WORKER_ENABLED: 'true'
      }
    },
    {
      // Continuous arrival-coverage monitor. Alerts (Ops review items + push)
      // are always on; schedule-only repair is opt-in at deployment time.
      name: 'driftdwells-arrival-coverage-monitor',
      cwd: __dirname,
      script: 'server/scripts/runArrivalCoverageMonitor.cjs',
      interpreter: 'node',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      restart_delay: 10000,
      max_restarts: 10,
      min_uptime: '10s',
      kill_timeout: 15000,
      env: {
        NODE_ENV: 'development',
        ARRIVAL_COVERAGE_MONITOR_INTERVAL_MS: '300000',
        ARRIVAL_COVERAGE_ALERTS_ENABLED: '1',
        ARRIVAL_COVERAGE_REPAIR_ENABLED: '0'
      },
      env_production: {
        NODE_ENV: 'production',
        ARRIVAL_COVERAGE_MONITOR_INTERVAL_MS: '300000',
        ARRIVAL_COVERAGE_ALERTS_ENABLED: '1',
        ARRIVAL_COVERAGE_REPAIR_ENABLED: '0'
      }
    }
  ]
};
