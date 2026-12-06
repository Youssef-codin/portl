/// <reference path="./.sst/platform/config.d.ts" />

// The cloud side of docs/deploy.md: the Oracle server, its tailnet key, the Neon project, and on AWS the stub
// product, the gateway's IAM user and the stub's event source mapping. The server's software is Compose.

export default $config({
    app(input) {
        return {
            name: 'portl',
            home: 'aws',
            // Not 'retain', which keeps only buckets and tables: the server and the database must outlive a removal.
            removal: input?.stage === 'production' ? 'retain-all' : 'remove',
            protect: input?.stage === 'production',
            providers: {
                oci: { package: '@pulumi/oci', version: '5.9.0' },
                tailscale: { package: '@pulumi/tailscale', version: '0.30.0' },
                neon: { package: '@sst-provider/neon', version: '0.13.0' },
            },
        };
    },
    async run() {
        const { readFileSync } = await import('node:fs');

        // There is one free Arm allowance, so there is one server, so there is one stage.
        if ($app.stage !== 'production') throw new Error('Deploy with --stage production');

        const TOPIC = 'identity.user-events';
        const KAFKA_PORT = 9093;

        const compartmentId = new sst.Secret('OciCompartmentId');
        const sshPublicKey = new sst.Secret('SshPublicKey');
        const kafkaHost = new sst.Secret('KafkaPublicHost');
        // Both come from the server once it runs (docs/deploy.md), so the first deploy goes without them and
        // without the event source mapping. SST puts set secrets in the environment before run().
        const redpandaCa = new sst.Secret('RedpandaCa', '');
        const stubBrokerPassword = new sst.Secret('RedpandaStubPassword', '');
        const eventsReady = Boolean(
            process.env.SST_SECRET_RedpandaCa && process.env.SST_SECRET_RedpandaStubPassword,
        );
        const budgetEmail = new sst.Secret('BudgetEmail');

        // Oracle: a public subnet that lets in only Caddy and Redpanda's TLS listener. SSH is over Tailscale.
        const vcn = new oci.core.Vcn('Vcn', {
            compartmentId: compartmentId.value,
            cidrBlocks: ['10.0.0.0/16'],
            displayName: 'portl',
            dnsLabel: 'portl',
        });
        const gateway = new oci.core.InternetGateway('InternetGateway', {
            compartmentId: compartmentId.value,
            vcnId: vcn.id,
            enabled: true,
        });
        const routes = new oci.core.RouteTable('Routes', {
            compartmentId: compartmentId.value,
            vcnId: vcn.id,
            routeRules: [
                { destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK', networkEntityId: gateway.id },
            ],
        });
        const tcpFromAnywhere = (port: number) => ({
            protocol: '6',
            source: '0.0.0.0/0',
            tcpOptions: { min: port, max: port },
        });
        const firewall = new oci.core.SecurityList('Firewall', {
            compartmentId: compartmentId.value,
            vcnId: vcn.id,
            displayName: 'portl',
            ingressSecurityRules: [
                tcpFromAnywhere(80),
                tcpFromAnywhere(443),
                tcpFromAnywhere(KAFKA_PORT),
                // Path MTU discovery.
                { protocol: '1', source: '0.0.0.0/0', icmpOptions: { type: 3, code: 4 } },
            ],
            egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0' }],
        });
        const subnet = new oci.core.Subnet('Subnet', {
            compartmentId: compartmentId.value,
            vcnId: vcn.id,
            cidrBlock: '10.0.0.0/24',
            dnsLabel: 'public',
            routeTableId: routes.id,
            securityListIds: [firewall.id],
        });

        const tailnetKey = new tailscale.TailnetKey('ServerKey', {
            description: 'portl server, first boot',
            preauthorized: true,
            reusable: false,
            expiry: 3600,
            // Once used or expired, `sst refresh` replaces it, for a new server (docs/deploy.md).
            recreateIfInvalid: 'always',
            // A tagged device's key never expires, so the server stays on the tailnet.
            tags: ['tag:portl'],
        });

        const availabilityDomain = oci.identity
            .getAvailabilityDomainsOutput({ compartmentId: compartmentId.value })
            .availabilityDomains.apply((domains) => domains[0].name);
        const ubuntu = oci.core
            .getImagesOutput({
                compartmentId: compartmentId.value,
                operatingSystem: 'Canonical Ubuntu',
                operatingSystemVersion: '24.04',
                shape: 'VM.Standard.A1.Flex',
                sortBy: 'TIMECREATED',
                sortOrder: 'DESC',
            })
            .images.apply((images) => images[0].id);
        const init = readFileSync('infra/server-init.sh', 'utf8');

        const server = new oci.core.Instance(
            'Server',
            {
                compartmentId: compartmentId.value,
                availabilityDomain,
                displayName: 'portl',
                // Spec: the whole Always Free Arm allowance.
                shape: 'VM.Standard.A1.Flex',
                shapeConfig: { ocpus: 2, memoryInGbs: 12 },
                sourceDetails: { sourceType: 'image', sourceId: ubuntu, bootVolumeSizeInGbs: '50' },
                // The reserved address below is the public one.
                createVnicDetails: { subnetId: subnet.id, assignPublicIp: 'false' },
                metadata: {
                    ssh_authorized_keys: sshPublicKey.value,
                    user_data: tailnetKey.key.apply((key) =>
                        Buffer.from(
                            init.replace(
                                'set -euo pipefail',
                                `set -euo pipefail\nTAILSCALE_AUTH_KEY='${key}'`,
                            ),
                        ).toString('base64'),
                    ),
                },
            },
            // A newer image or another first-boot script must not replace a running server.
            { ignoreChanges: ['sourceDetails', 'metadata'] },
        );

        const vnicId = oci.core
            .getVnicAttachmentsOutput({ compartmentId: compartmentId.value, instanceId: server.id })
            .vnicAttachments.apply((attachments) => attachments[0].vnicId);
        const privateIpId = oci.core.getPrivateIpsOutput({ vnicId }).privateIps.apply((ips) => ips[0].id);
        const address = new oci.core.PublicIp('Address', {
            compartmentId: compartmentId.value,
            lifetime: 'RESERVED',
            displayName: 'portl',
            privateIpId,
        });

        // Neon: identity's database. Connection strings stay in Neon's console, out of SST's outputs.
        new neon.Project('Database', {
            name: 'portl',
            // Close to the Lambdas, which the spec puts close to the server.
            regionId: $interpolate`aws-${aws.getRegionOutput().region}`,
            pgVersion: 17,
            defaultEndpointSettings: {
                autoscalingLimitMinCu: 0.25,
                autoscalingLimitMaxCu: 0.25,
                suspendTimeoutSeconds: 300,
            },
        });

        // AWS: the stub product, reached through its IAM-auth function URL and its event source mapping.
        const stub = new sst.aws.Function('Stub', {
            handler: 'packages/stub-product/src/handler.handler',
            runtime: 'nodejs24.x',
            architecture: 'arm64',
            timeout: '10 seconds',
            url: { authorization: 'iam' },
            // The event source mapping reads these as the function's role.
            permissions: [
                {
                    actions: ['secretsmanager:GetSecretValue'],
                    resources: ['arn:aws:secretsmanager:*:*:secret:portl/redpanda/*'],
                },
            ],
        });

        if (eventsReady) {
            const brokerLogin = new aws.secretsmanager.Secret('StubBrokerLogin', {
                name: 'portl/redpanda/stub-login',
                recoveryWindowInDays: 0,
            });
            new aws.secretsmanager.SecretVersion('StubBrokerLoginValue', {
                secretId: brokerLogin.id,
                secretString: $jsonStringify({ username: 'stub', password: stubBrokerPassword.value }),
            });
            const brokerCa = new aws.secretsmanager.Secret('RedpandaCaCertificate', {
                name: 'portl/redpanda/ca',
                recoveryWindowInDays: 0,
            });
            new aws.secretsmanager.SecretVersion('RedpandaCaCertificateValue', {
                secretId: brokerCa.id,
                secretString: $jsonStringify({ certificate: redpandaCa.value }),
            });

            new aws.lambda.EventSourceMapping('StubEvents', {
                functionName: stub.arn,
                topics: [TOPIC],
                startingPosition: 'TRIM_HORIZON',
                selfManagedEventSource: {
                    endpoints: { KAFKA_BOOTSTRAP_SERVERS: $interpolate`${kafkaHost.value}:${KAFKA_PORT}` },
                },
                selfManagedKafkaEventSourceConfig: { consumerGroupId: 'stub' },
                sourceAccessConfigurations: [
                    { type: 'SASL_SCRAM_256_AUTH', uri: brokerLogin.arn },
                    { type: 'SERVER_ROOT_CA_CERTIFICATE', uri: brokerCa.arn },
                ],
            });
        }

        // The gateways' user may call function URLs and nothing else. Its access key is made by hand, so the
        // secret is never in SST's state (docs/deploy.md).
        const gatewayUser = new aws.iam.User('GatewayUser', { name: 'portl-gateway' });
        // Each product's function ARN, as its team gives it (docs/deploy.md, step 8).
        const products = [stub.arn];
        new aws.iam.UserPolicy('GatewayInvoke', {
            name: 'portl-invoke',
            user: gatewayUser.name,
            policy: $jsonStringify({
                Version: '2012-10-17',
                Statement: [
                    {
                        Effect: 'Allow',
                        Action: 'lambda:InvokeFunctionUrl',
                        Resource: products,
                        Condition: { StringEquals: { 'lambda:FunctionUrlAuthType': 'AWS_IAM' } },
                    },
                    {
                        Effect: 'Allow',
                        Action: 'lambda:InvokeFunction',
                        Resource: products,
                        Condition: { Bool: { 'lambda:InvokedViaFunctionUrl': 'true' } },
                    },
                ],
            }),
        });

        // Every request past the gateway invokes a Lambda.
        new aws.budgets.Budget('Budget', {
            name: 'portl',
            budgetType: 'COST',
            limitAmount: '5',
            limitUnit: 'USD',
            timeUnit: 'MONTHLY',
            notifications: [
                {
                    comparisonOperator: 'GREATER_THAN',
                    threshold: 80,
                    thresholdType: 'PERCENTAGE',
                    notificationType: 'ACTUAL',
                    subscriberEmailAddresses: [budgetEmail.value],
                },
            ],
        });

        return {
            serverPublicIp: address.ipAddress,
            stubUrl: stub.url,
            gatewayUser: gatewayUser.name,
            stubReadsEvents: eventsReady,
        };
    },
});
