# Fyllo 沙箱凭证接口设计

Not built yet: `Sandbox.withCredentials`、凭证契约测试和 E2B 后端的两种凭证交付方式。

`Sandbox.withCredentials(request, { signal }, use)` 让宿主侧工具为沙箱内的一次操作申请认证能力。后端负责准备和清理。**操作结果和清理结果是两件事。** 例如，Git 已确认推送成功，但后端无法确认凭证已撤销。工具要同时报告这两个结果，不能因此重推。

Git Workspace 用它在沙箱里直接克隆、抓取和推送。Git 对象在沙箱和远端之间传输。Engine 不用为传输仓库数据建立本地镜像。Git 是这个接口的使用者，仓库、分支和 Git 命令都不属于 Sandbox 接口。

## 1. 职责和授权范围

| 参与方 | 职责 |
| --- | --- |
| 应用 | 决定允许访问的远端、使用的身份和权限，显式启用后端的交付方式。账号密码、应用侧私钥路径和远端地址来自应用配置。 |
| 宿主侧工具 | 根据操作选择配置，构造请求和命令，等待命令结束，解读结果并脱敏。Worker 可以选择仓库别名，不能填写凭证。 |
| Fyllo Core | 在 [Sandbox SPI](design/02-spi.md#sandbox) 中定义请求、回调参数、返回值和生命周期。`withSandbox` 仍将同一个沙箱交给 Workspace 和工具。 |
| 沙箱后端 | 将凭证转换为命令可用的形式，串行管理同一沙箱的授权，回收资源，阻止复用清理结果不明的沙箱。 |

**一次操作指一次宿主侧回调，不是一次网络请求。** 同一次克隆可以发起多次请求。工具必须在回调内等待命令结束，不能把授权留给后台任务。普通 `exec` 不自动继承认证信息。回调限定授权的使用时间，不隔离同一沙箱里的进程。

本设计对[工作区无凭证的约定](design/05-safety.md#credentials)提出一项例外：只有应用显式启用后，后端才可以临时向沙箱交付下表中的内容。`WorkspaceHandle.env`、工作区说明和工具参数始终不携带凭证。

| 请求 | E2B 交付方式 | 命令拿到什么 | 应用必须接受的限制 |
| --- | --- | --- | --- |
| HTTPS Basic | `egress` | 带随机占位符的完整 `Authorization` 值 | 真实密码交给 E2B 和目标服务。能读取占位符的进程在规则有效期间也能使用授权。 |
| SSH 私钥 | `temporaryFile` | 沙箱内私钥文件的绝对路径 | **私钥内容进入沙箱。** 同一用户的进程也能读取。删除文件不能收回副本。 |

应用按整个沙箱能获得的权限选择身份。用可写账号执行克隆不会把账号变成只读。工具的风险等级和 Git 服务的权限检查各有作用，前者不能限制凭证本身的权限。

## 2. Core 接口

下列类型由 `@fyllo-agent/core/spi` 导出。`Sandbox` 只列新增成员。工具直接使用这些类型，后端的 SDK 类型不进入 Core。

`request.type` 决定命令如何使用授权，`auth.type` 描述应用提供的认证材料。交付方式由后端配置决定。例如，工具请求 HTTPS Basic 认证，不指定出网代理。

```ts
export type CredentialRequest =
  | {
      type: 'https'
      origin: string
      auth: { type: 'basic'; username: string; password: string }
    }
  | {
      type: 'ssh'
      auth: { type: 'privateKey'; path: string }
    }

export type CredentialBinding =
  | { type: 'https'; authorization: string }
  | { type: 'ssh'; identityFile: string }

export type CredentialResult<T> =
  | { status: 'completed'; value: T }
  | {
      status: 'cleanupFailed'
      error: Error
      operation:
        | { status: 'notStarted'; error: unknown }
        | { status: 'returned'; value: T }
        | { status: 'threw'; error: unknown }
    }

export interface Sandbox {
  withCredentials?<R extends CredentialRequest, T>(
    request: R,
    options: { signal: AbortSignal },
    use: (binding: Extract<CredentialBinding, { type: R['type'] }>) => Promise<T>,
  ): Promise<CredentialResult<T>>
}
```

- `origin` 是目标 HTTPS 源，例如 `https://git.example.com`。工具从应用选定的 URL 取 `origin`，不传路径。`authorization` 包含认证方案前缀，不含请求头名。
- `auth.path` 是应用所在机器上的私钥路径。`identityFile` 是沙箱内的路径，两者不能互换。
- 后端交给回调的 `binding.type` 必须等于 `request.type`。传入确定的 `https` 请求时，TypeScript 直接推导出 `binding.authorization`，无需在工具里再判断一次。
- 无需认证时，工具直接使用 `sandbox.exec`。需要认证但方法缺失、配置未启用或平台不支持时，工具或后端在启动远端命令前报错，不切换认证方式。

## 3. 准备、执行和清理

1. **等待。** 后端按沙箱实例排队。已取消的请求直接拒绝。排队时取消就退出队列，不创建资源。
2. **准备。** 取得执行权后重新检查取消信号和沙箱是否可用。后端记录本次需要回收的资源，再安装规则或写入文件。准备失败或调用回调前收到取消信号时，跳过 `use`，清理已创建或可能已创建的资源。
3. **执行。** 后端调用一次 `use(binding)`。工具只在回调内使用 `binding`，不保存它或把它作为结果返回。工具把同一个 `signal` 传给 `exec`，等待所有使用授权的工作结束。后端等回调返回或抛错。收到取消信号不能代替回调结束，也不能抹掉已经确认的结果。
4. **清理。** 后端在 `finally` 中等待清理结束。清理有独立的超时，不使用已取消的调用信号。某一步失败仍要尝试其他独立的清理步骤。无法确认资源已回收时，先隔离沙箱，再向调用方返回结果并拒绝排队的请求。

### 调用方如何判定结果

| 清理前发生了什么 | 清理成功或没有待清理资源 | 清理失败或无法确认 |
| --- | --- | --- |
| 准备失败或取消，未调用 `use` | 抛出准备错误或取消原因 | 返回 `cleanupFailed`，`operation.status` 为 `notStarted`，保留原错误 |
| `use` 返回 `value` | 返回 `{ status: 'completed', value }` | 返回 `cleanupFailed`，`operation.status` 为 `returned`，保留 `value` |
| `use` 抛出错误 | 重新抛出回调错误 | 返回 `cleanupFailed`，`operation.status` 为 `threw`，保留原错误 |

清理失败时，外层 `error` 描述清理错误，`operation` 只描述回调。用返回值区分两种结果，调用方在 `returned` 分支仍能得到类型为 `T` 的值。只捕获异常会漏掉清理失败。

`completed` 和 `returned` 都不表示命令成功。若 `T` 是 `SandboxExecResult`，工具仍须检查 `stopped`、`signal` 和 `exitCode`。`threw` 也不表示命令从未启动。推送中断且远端结果不明时，报告「推送结果未知」。后端不重放回调。

### 错误和敏感信息

后端把平台错误转换为不含敏感值的错误，指出失败步骤。工具对回调返回的内容和抛出的错误负责。后端不知道任意 `T` 的结构，不能替工具清洗业务结果。

请求、回调参数、平台原始响应、密码及其 Basic 编码、占位符、私钥和临时路径不得写入日志、工具记录或模型可见的结果。工具只报告必要的结果和脱敏后的诊断信息。尤其要在抛错前处理错误消息：[工具绑定](../../packages/core/src/shell/tools.ts)会在记录工具结果前将错误消息写入日志。

## 4. 并发、隔离和恢复

**后端按沙箱 ID 管理授权，不按某次 `acquire` 返回的对象管理。** 同一沙箱的多次 `withCredentials` 从准备到清理串行执行，即使访问不同域名。不同沙箱可并行。对同一沙箱再次执行 `acquire` 或 `release` 时，先等待正在执行的授权操作完成清理。不能把活跃的授权当成上次崩溃留下的资源，也不能在回调中途暂停或销毁沙箱。

工具在 `use` 内调用同一沙箱的 `exec`，该调用不能再等待自己占用的凭证队列。同一沙箱不嵌套申请凭证。Git Workspace 按 Ticket 串行执行自己的 Git 和 Shell 工具，避免它们相互干扰。后端的凭证队列不保证其他进程停止运行。

| 时机 | 后端行为 |
| --- | --- |
| 确认清理成功 | 结束本次授权，下一次申请可以开始。 |
| 清理失败、清理超时或撤销结果不明 | 隔离整个沙箱。所有句柄都拒绝新的 `exec`、`readFile`、`writeFile` 和 `withCredentials`。已排队但未开始的申请也要拒绝。 |
| 再次 `acquire` 或进程重启后接管 | 在交付句柄前检查未完成的清理，必要时继续清理。只有确认已清理才能复用。无法确认时拒绝交付，不能仅凭进程重启或沙箱已暂停判定安全。 |
| `release('keep')` | 停止运行并保留工作目录。暂停不解除隔离。 |
| `release('destroy')` | 允许销毁沙箱。仍须清理沙箱外的资源，例如 E2B Secret。销毁沙箱不等于删除 Secret。 |

隔离是后端的访问限制，不是新的公开状态，也不代表撤销已经成功。后端不能因为清理失败就擅自丢弃未提交的工作。

进程崩溃时，`finally` 可能根本没有执行。后端在分配临时资源前，先把恢复记录持久保存在沙箱外。记录只包含定位资源和恢复配置所需的标识，不保存凭证或占位符。Worker 不能改写这份记录。后端确认清理完成后才移除记录。重启后读不到可靠的记录时，拒绝复用该沙箱。

## 5. Git 工具如何使用接口

应用显式选择 E2B 的交付方式。`credentials` 是 `E2bSandboxOptions` 的可选字段，`https` 和 `ssh` 各自可选。以下示例只启用 HTTPS。`connection` 是应用的连接和模板配置，`workspace` 是应用选择的 `SandboxedWorkspace`。

```ts
import { withSandbox } from '@fyllo-agent/core'
import { e2bSandbox } from '@fyllo-agent/sandbox-e2b'

const backend = e2bSandbox({
  ...connection,
  credentials: { https: 'egress' },
})
const provider = withSandbox(backend, workspace, { kind: 'git' })
```

下面只展示克隆时的下载步骤。工作区已选定仓库，并在沙箱内准备好独立的空目录 `tmp`。工具通过 [ToolContext.secrets](../../packages/core/src/spi/tools.ts) 取得应用配置的账号密码。只有下载命令使用占位符。工具在清理成功后再检出文件。

```ts
import type { ToolContext, ToolResult } from '@fyllo-agent/core'
import type { SandboxExecResult } from '@fyllo-agent/core/spi'

function describeDownload(command: SandboxExecResult): ToolResult {
  return command.stopped || command.signal || command.exitCode !== 0
    ? { text: '下载未完成', isError: true }
    : { text: '下载完成' }
}

async function download({ workspace, secrets, signal }: ToolContext, tmp: string): Promise<ToolResult> {
  const sandbox = workspace?.sandbox
  if (!sandbox?.withCredentials) throw new Error('沙箱不支持凭证')

  const url = new URL('https://git.example.com/team/api.git')
  const username = await secrets.get('gitUsername')
  const password = await secrets.get('gitPassword')
  const result = await sandbox.withCredentials(
    { type: 'https', origin: url.origin, auth: { type: 'basic', username, password } },
    { signal },
    binding => sandbox.exec(
      ['git', '--config-env=http.extraHeader=GIT_REQUEST_HEADER',
        'clone', '--no-checkout', '--depth=1', '--single-branch', '--no-tags', '--', url.href, tmp],
      {
        env: {
          GIT_REQUEST_HEADER: 'Authorization: ' + binding.authorization,
          GIT_TERMINAL_PROMPT: '0',
        },
        signal,
        timeoutMs: 120_000,
      },
    ),
  )

  if (result.status === 'completed') return describeDownload(result.value)

  const op = result.operation
  let outcome: string
  switch (op.status) {
    case 'notStarted': outcome = '未开始下载'; break
    case 'threw': outcome = '下载结果未知'; break
    case 'returned': outcome = describeDownload(op.value).text; break
  }
  return { text: outcome + '，凭证清理未确认，沙箱已隔离', isError: true }
}
```

## 6. E2B 后端

以下使用 `e2b@2.68.0`。`e2bSandbox` 将连接配置和凭证配置交给 [sandboxOn](../../packages/sandbox-e2b/src/e2b-sandbox.ts)。同一沙箱的句柄共享队列与隔离状态。每次操作先检查隔离状态，再执行自动唤醒。后端内部的恢复和销毁操作仍可进行。

### HTTPS Basic：`egress`

1. **确认范围。** 应用信任目标服务，沙箱内的客户端信任[出网代理证书](https://docs.e2b.dev/network/internet-access#tls-certificates)。[规则键](https://docs.e2b.dev/network/internet-access#matching-hosts)只用确切域名，例如 `git.example.com`。目标域名必须由 `allowOut` 允许。规则不能按仓库路径或端口区分同一域名下的服务。后端拒绝带非默认端口的源，不能去掉端口后扩大授权范围。
2. **确认原配置。** [更新网络配置](https://docs.e2b.dev/network/internet-access#updating-network-settings-on-a-running-sandbox)会替换整份出网配置。后端以创建沙箱时保存、重连时能重建的配置为准，包括允许和拒绝列表、规则、代理和 DNS 配置。沙箱详情会隐藏含随机占位符的请求头，不能只靠回读恢复。后端无法确认原配置、其他管理者也在改写配置或已有规则冲突时，拒绝本次操作。
3. **创建临时 Secret。** 先记录沙箱 ID 和本次唯一的 Secret 名称，再用同一连接配置调用 `Secret.create`。值为 `username:password` 的 Base64 编码，设置 [`randomizedPlaceholder: true`](https://docs.e2b.dev/secrets/create#randomized-placeholders)。返回值未确认启用随机占位符时，清理 Secret 并报错。
4. **安装规则。** 用 `'Basic ' + Secret.fill(secret)` 生成 `authorization`，不再编码占位符。调用 `remote.updateNetwork`，保留原有出网限制，把相同的值写入目标域名的 `transform.headers.Authorization` 并交给回调。
5. **回收。** 恢复原有出网配置，再调用 [`Secret.destroy`](https://docs.e2b.dev/secrets/delete)。即使恢复失败也要尝试销毁 Secret。创建请求的响应丢失时，按预先记录的唯一名称核对资源。只有确认原配置已恢复且临时 Secret 已不存在，才能清除恢复记录。请求仍可能生效时，不能把一次未查到当作清理成功。

[代理只在请求头恰好有一个值且完全匹配时注入凭证](https://docs.e2b.dev/secrets/inject#randomized-placeholders)。请求头缺失、重复、不匹配或解析失败时，请求仍会转发，但不带该请求头。验证注入必须使用能区分认证与匿名访问的目标。删除 Secret 会阻止新的解析，已经完成解析的请求仍可能成功。删除 Secret 不会撤销 Git 服务端的账号或令牌。

### SSH 私钥：`temporaryFile`

应用显式设置 `credentials: { ssh: 'temporaryFile' }`，并确认沙箱内的进程可以接触这份私钥。后端在应用侧读取 `auth.path`，先记录本次临时资源的标识，再在沙箱工作树外创建独立临时目录（`0700`）和私钥文件（`0600`）。写入成功后才将文件绝对路径作为 `identityFile` 交给回调。

工具只为本次命令指定 `ssh -i`，保留主机密钥校验。后端在命令结束或写入中途失败时删除文件和目录。确认删除只说明临时资源已移除，不保证私钥没有被复制。

## 7. 验收

| 范围 | 必须验证的行为 |
| --- | --- |
| [Sandbox 契约](../../packages/testing/src/contract/sandbox.ts) | 未实现可选方法的后端仍通过原契约。支持凭证的后端运行凭证契约。HTTPS 和 SSH 回调分别只能访问对应字段。 |
| 生命周期 | 覆盖结果表中的六种组合。准备失败不调用回调，成功只调用一次。非零退出、超时、取消均等待清理。已确认推送成功但清理失败时，工具报告两件事且不重推。 |
| 并发和取消 | 同一沙箱的两个句柄不混用账号。排队取消不创建资源。回调内 `exec` 能完成。不同沙箱可并行。`release` 等待清理。 |
| 隔离和恢复 | 清理未确认时，旧句柄、排队请求、重新获取和进程重启都不能绕过隔离。验证 `keep` 后仍隔离、确认清理后可复用、`destroy` 后仍回收外部资源。 |
| 工具和日志 | 使用虚构凭证检查正常输出、报错、工具记录、工作区说明、环境和 Git 配置。普通命令不继承授权。 |
| E2B HTTPS | 核对请求头匹配与缺失、重复、不匹配的行为。验证安装失败、响应丢失、恢复失败时的资源回收，以及原配置恢复和 Secret 销毁。 |
| E2B SSH | 核对目录和文件权限、写入中断和执行结束后的清理。 |

原方案已用本地 HTTPS 服务和模拟后端验证工具调用、占位符匹配和清理顺序。模拟控制接口收到了创建 Secret、安装和恢复出网配置、销毁 Secret 的 SDK 请求。这些结果不覆盖上述隔离、重启恢复和结果契约。

真实 E2B 环境还需验证代理注入、客户端证书信任、撤销前后新旧连接的行为，以及 SSH 登录和临时文件清理。
