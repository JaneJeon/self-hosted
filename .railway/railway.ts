import {
  defineRailway,
  github,
  preserve,
  project,
  service,
  volume
} from 'railway/iac'

// Railway stores Railpack/V3 and automatically detects the standard Dockerfiles.
// Match those stored defaults so adding one MCP does not update every service.
// Manage the MCP stack and its existing private admin router. Other Railway
// services remain outside this partial. Preserve all router credentials/state.
export const partial = 'mcp'

export default defineRailway(() => {
  const telegramData = volume('telegram-mcp-volume', {
    alerts: { usage: { '100': {}, '80': {}, '95': {} } },
    allowOnlineResize: true,
    region: 'us-west2',
    sizeMB: 5000
  })
  const whatsappData = volume('whatsapp-mcp-volume', {
    alerts: { usage: { '100': {}, '80': {}, '95': {} } },
    allowOnlineResize: true,
    region: 'us-west2',
    sizeMB: 5000
  })
  const adminRouterData = volume('rat-volume', {
    alerts: { usage: { '100': {}, '80': {}, '95': {} } },
    allowOnlineResize: true,
    region: 'us-west2',
    sizeMB: 5000
  })

  // Preserve existing router settings and state; own its source and console URL.
  const adminNetwork = service('Tailscale', {
    build: { builder: 'NIXPACKS', buildEnvironment: 'V3' },
    volumeMounts: { '/var/lib': adminRouterData },
    source: github('JaneJeon/self-hosted', {
      branch: 'master',
      checkSuites: true,
      rootDirectory: '/services/tailscale'
    }),
    env: {
      PORT: preserve(),
      PROMETHEUS_HOST: preserve(),
      TS_AUTHKEY: preserve(),
      TS_AUTH_ONCE: 'true',
      TS_LOCAL_ADDR_PORT: preserve(),
      TS_ROUTES: preserve(),
      TS_STATE_DIR: preserve(),
      KEYCLOAK_ADMIN_URL:
        'https://railway-subnet-router.tailnet-8245.ts.net:8443/auth'
    }
  })

  const telegram = service('Telegram MCP', {
    build: {
      builder: 'RAILPACK',
      buildEnvironment: 'V3',
      watchPatterns: ['/services/telegram-mcp/**']
    },
    deploy: {
      runtime: 'V2',
      useLegacyStacker: false,
      ipv6EgressEnabled: false,
      restartPolicyMaxRetries: 3
    },
    source: github('JaneJeon/self-hosted', {
      branch: 'master',
      checkSuites: true,
      rootDirectory: '/services/telegram-mcp'
    }),
    healthcheck: '/ping',
    healthcheckTimeout: 180,
    replicas: { 'us-west2': 1 },
    volumeMounts: { '/data': telegramData },
    env: {
      MCP_URL: 'http://${{RAILWAY_PRIVATE_DOMAIN}}:8080/mcp',
      TELEGRAM_API_ID: preserve(),
      TELEGRAM_API_HASH: preserve(),
      TELEGRAM_SESSION_STRING: preserve()
    }
  })

  const whatsapp = service('Whatsapp MCP', {
    build: {
      builder: 'RAILPACK',
      buildEnvironment: 'V3',
      watchPatterns: ['/services/whatsapp-mcp/**']
    },
    deploy: {
      runtime: 'V2',
      useLegacyStacker: false,
      ipv6EgressEnabled: false,
      restartPolicyMaxRetries: 3
    },
    source: github('JaneJeon/self-hosted', {
      branch: 'master',
      checkSuites: true,
      rootDirectory: '/services/whatsapp-mcp'
    }),
    replicas: { 'us-west2': 1 },
    volumeMounts: { '/app/data': whatsappData },
    env: {
      B2_ACCOUNT_ID: preserve(),
      B2_ACCOUNT_KEY: preserve(),
      RESTIC_REPOSITORY: preserve(),
      RESTIC_PASSWORD: preserve(),
      KUMA_PUSH_PATH: preserve(),
      HEARTBEAT_URL:
        'http://${{"Uptime Kuma".RAILWAY_PRIVATE_DOMAIN}}:${{"Uptime Kuma".PORT}}${{KUMA_PUSH_PATH}}'
    }
  })

  const identity = service('Keycloak', {
    build: {
      builder: 'RAILPACK',
      buildEnvironment: 'V3',
      watchPatterns: ['/services/keycloak/**']
    },
    deploy: { restartPolicyType: 'ALWAYS' },
    source: github('JaneJeon/self-hosted', {
      branch: 'master',
      checkSuites: true,
      rootDirectory: '/services/keycloak'
    }),
    replicas: { 'us-west2': 1 },
    env: {
      KC_HOSTNAME_ADMIN: adminNetwork.env.KEYCLOAK_ADMIN_URL,
      KC_DB_URL:
        'jdbc:mysql://${{MySQL.RAILWAY_PRIVATE_DOMAIN}}:3306/${{MySQL.KEYCLOAK_MYSQL_DATABASE}}?sslMode=DISABLED&allowPublicKeyRetrieval=true',
      KC_DB_USERNAME: '${{MySQL.KEYCLOAK_MYSQL_USERNAME}}',
      KC_DB_PASSWORD: '${{MySQL.KEYCLOAK_MYSQL_PASSWORD}}',
      PRIVATE_URL: 'http://${{RAILWAY_PRIVATE_DOMAIN}}:8080/auth',
      PRIVATE_HOST: '${{RAILWAY_PRIVATE_DOMAIN}}:8080',
      ISSUER: 'https://mcp.janejeon.dev/auth/realms/personal',
      JWKS_URL:
        'http://${{RAILWAY_PRIVATE_DOMAIN}}:8080/auth/realms/personal/protocol/openid-connect/certs'
    }
  })

  const identityMcp = service('Keycloak MCP', {
    build: {
      builder: 'RAILPACK',
      buildEnvironment: 'V3',
      watchPatterns: ['/services/keycloak-mcp/**']
    },
    deploy: { restartPolicyType: 'ALWAYS' },
    source: github('JaneJeon/self-hosted', {
      branch: 'master',
      checkSuites: true,
      rootDirectory: '/services/keycloak-mcp'
    }),
    replicas: { 'us-west2': 1 },
    env: {
      KC_URL: identity.env.PRIVATE_URL,
      KC_REALM: 'personal',
      OIDC_CLIENT_ID: 'codex',
      QUARKUS_OIDC_TOKEN_ISSUER: identity.env.ISSUER,
      MCP_URL: 'http://${{RAILWAY_PRIVATE_DOMAIN}}:8080/mcp'
    }
  })

  const ebay = service('eBay MCP', {
    build: {
      builder: 'RAILPACK',
      buildEnvironment: 'V3',
      watchPatterns: ['/services/ebay-mcp/**']
    },
    deploy: { restartPolicyType: 'ALWAYS' },
    source: github('JaneJeon/self-hosted', {
      branch: 'master',
      checkSuites: true,
      rootDirectory: '/services/ebay-mcp'
    }),
    healthcheck: '/ping',
    healthcheckTimeout: 180,
    replicas: { 'us-west2': 1 },
    env: {
      PORT: '8080',
      MCP_URL: 'http://${{RAILWAY_PRIVATE_DOMAIN}}:8080/mcp',
      EBAY_API_ENV: 'production',
      EBAY_TOKEN_TYPE: 'application',
      EBAY_CLIENT_ID: preserve(),
      EBAY_CLIENT_SECRET: preserve(),
      EBAY_USER_REFRESH_TOKEN: preserve()
    }
  })

  const nextcloud = service('Nextcloud MCP', {
    build: {
      builder: 'RAILPACK',
      buildEnvironment: 'V3',
      watchPatterns: ['/services/nextcloud-mcp/**']
    },
    deploy: { restartPolicyType: 'ALWAYS' },
    source: github('JaneJeon/self-hosted', {
      branch: 'master',
      checkSuites: true,
      rootDirectory: '/services/nextcloud-mcp'
    }),
    healthcheck: '/health/live',
    healthcheckTimeout: 180,
    replicas: { 'us-west2': 1 },
    env: {
      PORT: '8080',
      MCP_URL: 'http://${{RAILWAY_PRIVATE_DOMAIN}}:8080/mcp',
      CALDAV_USERNAME: 'admin',
      CALDAV_PASSWORD: preserve()
    }
  })

  const gateway = service('agentgateway', {
    build: {
      builder: 'RAILPACK',
      buildEnvironment: 'V3',
      watchPatterns: ['/services/agentgateway/**']
    },
    deploy: { restartPolicyType: 'ALWAYS' },
    source: github('JaneJeon/self-hosted', {
      branch: 'master',
      checkSuites: true,
      rootDirectory: '/services/agentgateway'
    }),
    replicas: { 'us-west2': 1 },
    env: {
      TELEGRAM_MCP_URL: telegram.env.MCP_URL,
      WHATSAPP_MCP_HOST: whatsapp.env.RAILWAY_PRIVATE_DOMAIN,
      OIDC_ISSUER: identity.env.ISSUER,
      OIDC_JWKS_URL: identity.env.JWKS_URL,
      KEYCLOAK_HOST: identity.env.PRIVATE_HOST,
      KEYCLOAK_MCP_URL: identityMcp.env.MCP_URL,
      EBAY_MCP_URL: ebay.env.MCP_URL,
      NEXTCLOUD_MCP_URL: nextcloud.env.MCP_URL,
      MCP_ALLOWED_SUB: preserve(),
      AUTH0_ISSUER: preserve(),
      AUTH0_JWKS_URL: preserve(),
      AUTH0_AUDIENCE: preserve(),
      JANE_SUB: preserve()
    }
  })

  return project('Personal Project', {
    resources: [
      telegram,
      whatsapp,
      gateway,
      identity,
      identityMcp,
      ebay,
      nextcloud,
      adminNetwork,
      adminRouterData,
      telegramData,
      whatsappData
    ]
  })
})
