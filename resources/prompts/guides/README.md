topic 文件的写法：首行一句话说明，其后是适用角色与可执行步骤。

# guide topic 写法

> 本文件是示例 topic，也是 `guide()` 列表里的 `README`。

- **首行**（本文件第一行）是一句话说明：`guide()` 不带参数时会把它列在 topic 名后面，写成"做什么 + 什么时候用"。
- 第二段起写**适用角色**（如「适用：architect」），然后是**可执行步骤**：一步一个动作、带上要调用的工具和参数，不写背景叙述。
- 占位符与角色提示词相同：`{{mainBranch}}`（主工作分支，当前项目为 `{{mainBranch}}`）、`{{slug}}`、`{{sessionName}}`、`{{identity}}` 等，读取时按调用者替换。
- 文件名即 topic 名：`resources/prompts/guides/<topic>.md`，只用小写字母、数字和连字符。
- 模板里用「详见 guide(<topic>)」指向它，模板里只留指针和关键禁令。
