# Anne IA — Apresentação TCC (02/12/2026)

<!-- GUIA DE USO — não é slide, não colar na Gamma
1. Copie o texto de "PROMPT PARA A GAMMA" (PARTE 2) para o campo da Gamma.
2. Cole SÓ o bloco entre INÍCIO PARTE 1 e FIM PARTE 1. Cada linha `---` inicia um slide.
3. No agente da Gamma, peça para aplicar os BRIEFS DE IMAGEM da PARTE 2. Markdown sem URL não importa imagem; a imagem entra pelo agente ou pelo botão de upload.
-->

<!-- INÍCIO PARTE 1 — colar na Gamma -->

# Anne IA — O fim do vácuo no WhatsApp

- Cinco minutos de silêncio
- Cliente já abriu o concorrente
- Nasceu na B&B Doceria
- Objetivo: responder na hora

<!-- IMAGEM: cliente segurando celular com mensagem sem resposta e relógio marcando cinco minutos; ao fundo, balcão de doceria movimentado. -->

---

# O que a Anne faz

- Conversa sem menu
- Tom da casa
- Consulta na base
- Passa para a equipe com contexto
- Mesmo WhatsApp, sem app novo

<!-- IMAGEM: conversa de WhatsApp em bolhas naturais, sem menu de opções; ao lado, uma empresa ajustando o tom e consultando estoque antes de responder. -->

---

# Como foi construído

- WhatsApp → Evolution → RabbitMQ → n8n
- Agente chama a OpenRouter
- Postgres: memória, base e custo
- Painel + LiteLLM + Langfuse
- Isolamento por cliente

<!-- IMAGEM: diagrama limpo com setas do WhatsApp até o n8n e a OpenRouter, com um banco Postgres e um painel ao lado; sem logotipos de marcas reais. -->

---

# Validação e viabilidade

- Banco reaplicável
- Testes, CI e pentest
- Tailscale, RBAC e auditoria
- Custo em USD × cotação do dia
- Limites honestos

<!-- IMAGEM: quatro selos simples — banco, testes, cadeado e gráfico de custo em dólar — com muito espaço em branco; nenhum número impresso. -->

---

# Demo ao vivo + encerramento

- Conectar pelo painel
- Mandar mensagem real
- Resposta com dados da base
- Registro de tokens por cliente
- Contribuição e próximos passos

<!-- IMAGEM: painel exibindo código de pareamento de oito dígitos ao lado de um celular com a conversa e a resposta da Anne; sem número de telefone real. -->

<!-- FIM PARTE 1 — não colar nada abaixo desta linha na Gamma -->

## PARTE 2 — ROTEIRO (não colar na Gamma)

### PROMPT PARA A GAMMA — copiar para o campo da Gamma antes dos slides

Gere exatamente 5 slides em português do Brasil para uma apresentação de TCC. Use o texto dos slides exatamente como está, sem reescrever, sem acrescentar frases e sem criar slide de capa ou encerramento. Tópicos bem grandes: no máximo 5 por slide, cada um curto, com fonte grande e muito espaço em branco. Coloque uma imagem ilustrativa grande em cada slide, ocupando cerca de metade do card, mostrando visualmente aquilo que está sendo falado no slide. Estilo limpo e monocromático, com no máximo uma cor de acento. Não invente números, nomes, marcas, telefones ou dados de clientes. Não coloque texto dentro das imagens. Mantenha o texto preservado.

### BRIEFS DE IMAGEM POR SLIDE — enviar ao agente da Gamma

1. Cliente olhando celular com mensagem sem resposta, relógio marcando cinco minutos, balcão de doceria movimentado ao fundo.
2. Conversa de WhatsApp em bolhas naturais, sem menu de opções; empresa ajustando tom e consultando estoque antes de responder.
3. Diagrama com setas: WhatsApp → Evolution → RabbitMQ → n8n → OpenRouter; Postgres e painel ao lado.
4. Quatro selos simples: banco reaplicável, testes/CI, cadeado de acesso, gráfico de custo em USD. Sem números.
5. Painel com código de pareamento de oito dígitos ao lado do celular com a conversa e a resposta da Anne. Sem telefone real.

### NOTAS DO DECK — texto corrido (colar no Figma, uma por slide)

#### Slide 1 — capa (~20 s)

Bom dia. Meu nome é Fábio Luís Brizotti Filho, aluno do curso técnico em Desenvolvimento de Sistemas da ETEC Dr. Nelson Alves Vianna. Este trabalho apresenta a Anne IA, uma assistente de atendimento que responde pelo WhatsApp da própria empresa, e em nove minutos eu mostro o problema que ela resolve, como foi construída e o que já consegui validar.

#### Slide 2 — O problema (~1 min)

Quem já mandou mensagem para uma loja sabe como cinco minutos de silêncio parecem longos, e é nesse intervalo que o cliente abre o concorrente. Responder rápido faz parte da venda, não só do suporte. Eu acompanhei isso por nove meses em uma doceria: caixa cheio, pedido o dia inteiro, a mesma dúvida repetida sem resposta enquanto a equipe atendia o balcão. A Anne nasceu para cobrir esse intervalo, respondendo na hora e no tom da empresa. Ela não vem para tirar ninguém do balcão: vem para segurar a conversa nos momentos em que ninguém consegue digitar.

#### Slide 3 — O que a Anne faz (~1,5 min)

Ela conversa como uma pessoa da casa. Entende texto e áudio, então o cliente não precisa escolher opção de menu nem digitar um ou dois. O tom é o da empresa, formal, direto ou acolhedor, com preço, regra e limite servindo de parâmetro. Antes de responder, consulta a base: estoque, frete, prazo e forma de pagamento; pedido mais complicado só é montado com o que está registrado. Quando o assunto foge do que ela domina, passa para a equipe já com o histórico, sem o cliente repetir tudo de novo. E tudo acontece no WhatsApp que a empresa já usa, no mesmo número: o cliente não instala nada e a equipe não aprende uma ferramenta nova. Resposta longa chega em blocos curtos, com o aviso de digitando antes, como numa conversa normal. O ponto central é esse: é uma ferramenta que ajuda quem trabalha com atendimento, não um substituto para quem atende.

#### Slide 4 — Como foi construído (~2 min)

Por trás da conversa existe uma esteira de peças simples. A mensagem entra pelo WhatsApp, passa pela Evolution API e cai no RabbitMQ, que organiza o trabalho em quatro filas: entrada, processamento de inteligência artificial, envio e telemetria de custo. O n8n conduz as etapas e o agente chama o modelo pela OpenRouter. O PostgreSQL guarda a memória da conversa, a base de conhecimento, a persona e as regras de cada cliente, além do registro de tokens. O painel administra conexão, base, modelos e preços; o LiteLLM é o gateway usado no catálogo e no custeio; o Langfuse acompanha modelo, custo e latência sem guardar o conteúdo das conversas. Cada cliente fica isolado no banco e cada resposta e cada token ficam registrados, o que permite saber quanto cada atendimento custou.

#### Slide 5 — Validação e viabilidade (~1,5 min)

O sistema não é só o robô que responde. O banco é reaplicável, ou seja, pode ser recriado do zero sem perder o que já existe; os testes rodam e a integração contínua barra regressão antes de qualquer entrega. O acesso é feito por Tailscale, com permissões por perfil e auditoria de quem mexeu no quê. No painel, cada cliente vê os tokens do mês e o custo em dólar, que é a moeda que o provedor cobra; em reais, basta multiplicar pela cotação do dia, e eu não fixei um número porque o câmbio muda. Os limites são honestos: a conexão com o WhatsApp é não oficial e a qualidade das respostas ainda precisa ser avaliada com método. O que existe hoje é uma base técnica que funciona e que eu consigo medir.

#### Slide 6 — Demo ao vivo e encerramento (~3 min)

Vou mostrar o sistema conectando e respondendo uma mensagem real. No painel eu crio a instância com um número de teste e gero o código de pareamento de oito dígitos; no WhatsApp, em Aparelhos conectados, digito esse código. Se o pareamento não completar em uns quarenta segundos, eu não improviso: abro a instância que já está pareada e sigo mostrando a tela de conexão pronta. Em seguida envio uma pergunta comum de loja, algo como se vocês têm bolo de chocolate, quanto custa e quando entregam, e comento que a resposta saiu da base, sem menu e com o tom configurado; depois mostro no painel o registro dessa resposta e dos tokens do cliente, com o custo em dólar convertido pela cotação do dia. Para fechar: o que o trabalho entrega é resposta imediata no canal que o cliente já usa, com a equipe no controle do que a Anne pode dizer. Os limites são a conexão não oficial com o WhatsApp e a qualidade das respostas, que ainda vai ser avaliada; os próximos passos são essa avaliação, um limite de gasto por cliente e a versão do LiteLLM fixada. É uma ferramenta de apoio ao atendimento, feita para quem trabalha com isso, e é isso que eu coloco à disposição da banca.

### IDENTIDADE VISUAL DO DECK (aplicar quando o Figma liberar)

- Fundo `#F4F6F9`, cartão `#E8EEF7`, tinta `#0E1B2C` (16,01:1 sobre o fundo), texto secundário `#47566B` (6,90:1), acento `#1859C9` (5,86:1 sobre o fundo, 6,34:1 sobre branco), realce claro sobre fundo escuro `#9FB4D6` (8,23:1 sobre tinta).
- Aposentar papel `#F5F1EA`, tinta `#17191C` e laranja `#D15729` — o laranja dá 4,11:1 e reprova como texto.
- Uma cor de acento por slide, aplicada em uma palavra-chave; filete de 2 pt acima do título; sem sombra, gradiente, ícone decorativo ou texto dentro de imagem.
- Cada slide com uma imagem e uma ideia; telas do painel entram como captura, nunca como logotipo de marca real.

### CHECAGEM RÁPIDA ANTES DE ENSAIAR

- Deck com 6 slides: capa + 5 de conteúdo, uma nota de texto corrido em cada.
- Só tópicos nos slides; detalhes ficam nas notas.
- Sem menção a versões anteriores, provedores fora do fluxo atual, segredos, telefone ou dado de cliente.
- Tempos: 0,3 + 1 + 1,5 + 2 + 1,5 + 3 = 9,3 minutos; cerca de 30 segundos de folga.
