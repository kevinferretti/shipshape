import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost, apiPatch, apiDelete } from '@/lib/api';

export interface ProgramOwner {
  id: string;
  name: string;
  email: string;
}

export interface Program {
  id: string;
  name: string;
  color: string;
  emoji?: string | null;
  archived_at: string | null;
  created_at?: string;
  updated_at?: string;
  issue_count?: number;
  sprint_count?: number;
  owner: ProgramOwner | null;
}

// Query keys
export const programKeys = {
  all: ['programs'] as const,
  lists: () => [...programKeys.all, 'list'] as const,
  list: (filters?: Record<string, unknown>) => [...programKeys.lists(), filters] as const,
  details: () => [...programKeys.all, 'detail'] as const,
  detail: (id: string) => [...programKeys.details(), id] as const,
};

// Fetch programs
async function fetchPrograms(): Promise<Program[]> {
  const res = await apiGet('/api/programs');
  if (!res.ok) {
    const error = new Error('Failed to fetch programs') as Error & { status: number };
    error.status = res.status;
    throw error;
  }
  return res.json();
}

// Create program
async function createProgramApi(data: { title: string }): Promise<Program> {
  const res = await apiPost('/api/programs', data);
  if (!res.ok) {
    const error = new Error('Failed to create program') as Error & { status: number };
    error.status = res.status;
    throw error;
  }
  return res.json();
}

// Update program
async function updateProgramApi(id: string, updates: Record<string, unknown>): Promise<Program> {
  const res = await apiPatch(`/api/programs/${id}`, updates);
  if (!res.ok) {
    const error = new Error('Failed to update program') as Error & { status: number };
    error.status = res.status;
    throw error;
  }
  return res.json();
}

// Delete program
async function deleteProgramApi(id: string): Promise<void> {
  const res = await apiDelete(`/api/programs/${id}`);
  if (!res.ok) {
    const error = new Error('Failed to delete program') as Error & { status: number };
    error.status = res.status;
    throw error;
  }
}

// Hook to get programs
export function useProgramsQuery() {
  return useQuery({
    queryKey: programKeys.lists(),
    queryFn: fetchPrograms,
    staleTime: 1000 * 60 * 5, // 5 minutes
  });
}

// Hook to create program with optimistic update
export function useCreateProgram() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data?: { title?: string }) =>
      createProgramApi({ title: data?.title ?? 'Untitled' }),
    onMutate: async (newProgram: { title?: string; } | undefined) => {
      await queryClient.cancelQueries({ queryKey: programKeys.lists() });
      const previousPrograms = queryClient.getQueryData<Program[]>(programKeys.lists());

      const optimisticProgram: Program = {
        id: `temp-${crypto.randomUUID()}`,
        name: newProgram?.title ?? 'Untitled',
        color: '#6B7280',
        emoji: null,
        archived_at: null,
        issue_count: 0,
        sprint_count: 0,
        owner: null,
      };

      queryClient.setQueryData<Program[]>(
        programKeys.lists(),
        (old: Program[] | undefined) => [optimisticProgram, ...(old || [])]
      );

      return { previousPrograms, optimisticId: optimisticProgram.id };
    },
    onError: (_err: Error, _newProgram: { title?: string; } | undefined, context: { previousPrograms: Program[] | undefined; optimisticId: string; } | undefined) => {
      if (context?.previousPrograms) {
        queryClient.setQueryData(programKeys.lists(), context.previousPrograms);
      }
    },
    onSuccess: (data: Program, _variables: { title?: string; } | undefined, context: { previousPrograms: Program[] | undefined; optimisticId: string; }) => {
      if (context?.optimisticId) {
        queryClient.setQueryData<Program[]>(
          programKeys.lists(),
          (old: Program[] | undefined) => old?.map((p: Program) => p.id === context.optimisticId ? data : p) || [data]
        );
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: programKeys.lists() });
    },
  });
}

// Hook to update program with optimistic update
export function useUpdateProgram() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, updates }: { id: string; updates: Partial<Program> & { owner_id?: string | null } }) => {
      // Map frontend field names to API field names
      const apiUpdates: Record<string, unknown> = {};
      if (updates.name !== undefined) apiUpdates.title = updates.name;
      if (updates.color !== undefined) apiUpdates.color = updates.color;
      if (updates.archived_at !== undefined) apiUpdates.archived_at = updates.archived_at;
      if (updates.owner_id !== undefined) apiUpdates.owner_id = updates.owner_id;
      return updateProgramApi(id, apiUpdates);
    },
    onMutate: async ({ id, updates }) => {
      await queryClient.cancelQueries({ queryKey: programKeys.lists() });
      const previousPrograms = queryClient.getQueryData<Program[]>(programKeys.lists());

      queryClient.setQueryData<Program[]>(
        programKeys.lists(),
        (old: Program[] | undefined) => old?.map((p: Program) => p.id === id ? { ...p, ...updates } : p) || []
      );

      return { previousPrograms };
    },
    onError: (_err: Error, _variables: { id: string; updates: Partial<Program> & { owner_id?: string | null; }; }, context: { previousPrograms: Program[] | undefined; } | undefined) => {
      if (context?.previousPrograms) {
        queryClient.setQueryData(programKeys.lists(), context.previousPrograms);
      }
    },
    onSuccess: (data: Program, { id }) => {
      queryClient.setQueryData<Program[]>(
        programKeys.lists(),
        (old: Program[] | undefined) => old?.map((p: Program) => p.id === id ? { ...p, ...data } : p) || []
      );
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: programKeys.lists() });
    },
  });
}

// Hook to delete program with optimistic update
export function useDeleteProgram() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => deleteProgramApi(id),
    onMutate: async (id: string) => {
      await queryClient.cancelQueries({ queryKey: programKeys.lists() });
      const previousPrograms = queryClient.getQueryData<Program[]>(programKeys.lists());

      queryClient.setQueryData<Program[]>(
        programKeys.lists(),
        (old: Program[] | undefined) => old?.filter((p: Program) => p.id !== id) || []
      );

      return { previousPrograms };
    },
    onError: (_err: Error, _id: string, context: { previousPrograms: Program[] | undefined; } | undefined) => {
      if (context?.previousPrograms) {
        queryClient.setQueryData(programKeys.lists(), context.previousPrograms);
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: programKeys.lists() });
    },
  });
}

// Compatibility hook that matches the old usePrograms interface
export function usePrograms() {
  const { data: programs = [], isLoading: loading, refetch } = useProgramsQuery();
  const createMutation = useCreateProgram();
  const updateMutation = useUpdateProgram();
  const deleteMutation = useDeleteProgram();

  const createProgram = async (): Promise<Program | null> => {
    try {
      return await createMutation.mutateAsync({});
    } catch {
      return null;
    }
  };

  const updateProgram = async (id: string, updates: Partial<Program> & { owner_id?: string | null }): Promise<Program | null> => {
    try {
      return await updateMutation.mutateAsync({ id, updates });
    } catch {
      return null;
    }
  };

  const deleteProgram = async (id: string): Promise<boolean> => {
    try {
      await deleteMutation.mutateAsync(id);
      return true;
    } catch {
      return false;
    }
  };

  const refreshPrograms = async (): Promise<void> => {
    await refetch();
  };

  return {
    programs,
    loading,
    createProgram,
    updateProgram,
    deleteProgram,
    refreshPrograms,
  };
}
