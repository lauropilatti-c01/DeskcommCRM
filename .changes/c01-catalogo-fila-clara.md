---
impacto: capacidade_nova
secao: alterado
titulo: Fila comercial distingue retornos atrasados e permite continuar a lista sem atendente
---
A consulta `crm_comercial_consultar`, operação `fila`, mostra cinco prioridades por padrão. Retornos de dias anteriores aparecem como atrasados, usando a data de Brasília. O resumo separa motivos exclusivos de sinais que podem ocorrer na mesma conversa; as contagens representam conversas, não a soma de casos e agendamentos.

O complemento sem atendente oferece `cursor_sem_dono` e `limite_sem_dono`, independentes da página principal. Ele informa seu recorte de dados e permanece da empresa toda mesmo ao filtrar a fila por atendente. Não representa todas as conversas sem responsável nem determina que a Marina deixou de atender. Nenhuma consulta envia mensagens, atribui conversas ou altera automações.
